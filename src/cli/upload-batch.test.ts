import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { HttpCall, HttpResult } from '../programs/api-client/policy.js';
import { runCli } from './run.js';
import { specViolation, startUploadSink } from './test-support/apple-spec-mock.js';

const env = { APP_STORE_CONNECT_KEY_ID: 'TEST', APP_STORE_CONNECT_PRIVATE_KEY: 'local-test-material' };
const group = 'IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE';
const reference = { placementProfileGroups: [{ placementProfileGroupId: group }], placementTypes: [{
    placementTypeId: 'APP_SCREENSHOT', acceptsAssetCategories: ['APP_SCREENSHOTS_AND_PREVIEWS'],
    specMappings: [{ placementGroupId: group, specs: ['spec-1'] }],
}], imageSpecs: [{ specId: 'spec-1' }],
features: [{ featureId: 'CUSTOM_PRODUCT_PAGES', placementPolicies: [{ placementType: 'APP_SCREENSHOT', groupLimits: [{ groupIds: [group], maxCount: 10 }] }] }] };
const ok = (data: unknown, status = 200): HttpResult => ({ status, headers: {}, data: { data } });
const noSleep = async () => {};

function files(n: number) {
    const dir = mkdtempSync(join(tmpdir(), 'batch-upload-'));
    return Array.from({ length: n }, (_, i) => { const f = join(dir, `${i + 1}.png`); writeFileSync(f, `img-${i + 1}`); return f; });
}

/** 一个模拟 Apple：readyAfter[imageNo] = 第几次 GET 才处理完（Infinity 表示一直在处理）。 */
function world(sinkUrl: string, opts: { readyAfter?: Record<number, number>; patchFailOnce?: boolean; placementDropOnce?: boolean } = {}) {
    const calls: HttpCall[] = [];
    let image = 0, placement = 0, inFlight = 0, maxInFlight = 0, patchFailed = false, dropped = false;
    const polls: Record<string, number> = {};
    const placementsByImage: Record<string, string> = {};
    const transport = { async send(call: HttpCall): Promise<HttpResult> {
        calls.push(call);
        const invalid = specViolation(call);
        if (invalid) return invalid;
        const u = call.url;
        if (u === '/appCustomProductPageLocalizations/LOC') return ok({ id: 'LOC', relationships: { appCustomProductPageVersion: { data: { id: 'V' } } } });
        if (u === '/appCustomProductPageVersions/V') return ok({ id: 'V', relationships: { appCustomProductPage: { data: { id: 'CPP' } } } });
        if (u === '/appCustomProductPages/CPP') return ok({ id: 'CPP', relationships: { app: { data: { id: 'APP' } } } });
        if (u === '/apps/APP/assetLibrary') return ok({ id: 'LIB' });
        if (u === '/appAssetLibraryRefData') return ok([{ id: 'ref', attributes: reference }]);
        if (u === '/appCustomProductPageLocalizations/LOC/placements') {
            const img = (call.params as any)?.['filter[image]'];
            return ok(img && placementsByImage[img] ? [{ id: placementsByImage[img] }] : []);
        }
        if (u === '/appAssetLibraryImages' && call.method === 'POST') {
            inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((r) => setTimeout(r, 5));
            return ok({ id: `IMAGE-${++image}`, attributes: { uploadOperations: [{ method: 'PUT', url: `${sinkUrl}/${image}` }] } }, 201);
        }
        const m = /^\/appAssetLibraryImages\/(IMAGE-(\d+))$/.exec(u);
        if (m && call.method === 'PATCH') {
            if (opts.patchFailOnce && !patchFailed) { patchFailed = true; return { status: 503, headers: {}, data: { errors: [{ status: '503', code: 'UNAVAILABLE' }] } }; }
            inFlight--;
            return ok({ id: m[1] });
        }
        if (m && call.method === 'GET') {
            polls[m[1]!] = (polls[m[1]!] ?? 0) + 1;
            const need = opts.readyAfter?.[Number(m[2])] ?? 1;
            return ok({ id: m[1], attributes: polls[m[1]!]! >= need ? { state: 'PREPARE_FOR_SUBMISSION', specId: 'spec-1' } : { state: 'UPLOAD_COMPLETE' } });
        }
        if (m && call.method === 'DELETE') return { status: 204, headers: {}, data: undefined };
        if (u === '/appAssetLibraryPlacements' && call.method === 'POST') {
            const img = (call.data as any).data.relationships.image.data.id;
            const id = `P-${img}`;
            placementsByImage[img] = id; placement++;
            if (opts.placementDropOnce && !dropped) { dropped = true; throw Object.assign(new Error('socket connection was closed unexpectedly'), { code: 'ECONNRESET' }); }
            return ok({ id }, 201);
        }
        if (u === '/appAssetLibraryPlacementOrderingRequests') return ok({ id: 'ORDER' }, 201);
        throw new Error(`unexpected ${call.method} ${u}`);
    } };
    return { transport, calls, stats: () => ({ maxInFlight, placement, polls }) };
}

const cmd = (paths: string[], extra: string[] = []) => ['screenshot', 'upload', '--app-id', 'APP', '--app-custom-product-page-localization-id', 'LOC',
    '--placement-group', group, '--image-paths', JSON.stringify(paths), ...extra, '--yes'];
const posts = (calls: HttpCall[], url: string) => calls.filter((c) => c.method === 'POST' && c.url === url);

describe('screenshot upload batch: concurrency, waiting, resume', () => {
    test('uploads concurrently within the limit and orders placements by input order', async () => {
        const sink = await startUploadSink();
        try {
            const paths = files(6);
            const w = world(sink.url, { readyAfter: { 1: 4 } }); // 第 1 张处理最慢
            const r = await runCli(cmd(paths, ['--concurrency', '3']), { env, transport: w.transport, sleep: noSleep });
            expect(r.stderr).toBe('');
            expect(r.code).toBe(0);
            expect(w.stats().maxInFlight).toBeGreaterThan(1);
            expect(w.stats().maxInFlight).toBeLessThanOrEqual(3);
            const order = posts(w.calls, '/appAssetLibraryPlacementOrderingRequests')[0]!;
            expect((order.data as any).data.relationships.orderedPlacements.data.map((p: any) => p.id))
                .toEqual(['P-IMAGE-1', 'P-IMAGE-2', 'P-IMAGE-3', 'P-IMAGE-4', 'P-IMAGE-5', 'P-IMAGE-6']);
            // 所有图处理完才开始挂 placement
            const firstPlacement = w.calls.findIndex((c) => c.url === '/appAssetLibraryPlacements');
            const lastPoll = w.calls.map((c) => c.method === 'GET' && c.url.startsWith('/appAssetLibraryImages/')).lastIndexOf(true);
            expect(firstPlacement).toBeGreaterThan(lastPoll);
            expect(JSON.parse(r.stdout).timings.concurrency).toBe(3);
        } finally { await sink.stop(); }
    });

    test('processing timeout without --state: no placements, new images cleaned up', async () => {
        const sink = await startUploadSink();
        try {
            const paths = files(3);
            const w = world(sink.url, { readyAfter: { 2: Infinity } });
            const r = await runCli(cmd(paths, ['--wait-timeout-seconds', '10']), { env, transport: w.transport, sleep: noSleep });
            expect(r.code).not.toBe(0);
            expect(r.stderr).toContain('仍在处理');
            expect(posts(w.calls, '/appAssetLibraryPlacements')).toHaveLength(0);
            const deleted = w.calls.filter((c) => c.method === 'DELETE').map((c) => c.url).sort();
            expect(deleted).toEqual(['/appAssetLibraryImages/IMAGE-1', '/appAssetLibraryImages/IMAGE-2', '/appAssetLibraryImages/IMAGE-3']);
        } finally { await sink.stop(); }
    });

    test('--state keeps images on failure and the rerun reuses them without re-uploading', async () => {
        const sink = await startUploadSink();
        try {
            const paths = files(3);
            const state = join(mkdtempSync(join(tmpdir(), 'state-')), 'upload.json');
            const first = world(sink.url, { readyAfter: { 3: Infinity } });
            const r1 = await runCli(cmd(paths, ['--wait-timeout-seconds', '10', '--state', state]), { env, transport: first.transport, sleep: noSleep });
            expect(r1.code).not.toBe(0);
            expect(first.calls.some((c) => c.method === 'DELETE')).toBe(false);
            const saved = JSON.parse(readFileSync(state, 'utf8'));
            expect(Object.values(saved.images).sort()).toEqual(['IMAGE-1', 'IMAGE-2', 'IMAGE-3']);

            const second = world(sink.url);
            const r2 = await runCli(cmd(paths, ['--state', state]), { env, transport: second.transport, sleep: noSleep });
            expect(r2.stderr).toBe('');
            expect(r2.code).toBe(0);
            expect(posts(second.calls, '/appAssetLibraryImages')).toHaveLength(0);
            expect(JSON.parse(r2.stdout).orderedPlacementIds).toEqual(['P-IMAGE-1', 'P-IMAGE-2', 'P-IMAGE-3']);
            expect(existsSync(state)).toBe(true);
        } finally { await sink.stop(); }
    });

    test('transient commit failure is retried; a lost placement response is not duplicated', async () => {
        const sink = await startUploadSink();
        try {
            const paths = files(2);
            const w = world(sink.url, { patchFailOnce: true, placementDropOnce: true });
            const r = await runCli(cmd(paths, ['--concurrency', '1']), { env, transport: w.transport, sleep: noSleep });
            expect(r.stderr).toBe('');
            expect(r.code).toBe(0);
            expect(w.calls.filter((c) => c.method === 'PATCH')).toHaveLength(3);
            expect(posts(w.calls, '/appAssetLibraryPlacements')).toHaveLength(2);
            expect(JSON.parse(r.stdout).orderedPlacementIds).toEqual(['P-IMAGE-1', 'P-IMAGE-2']);
        } finally { await sink.stop(); }
    });

    test('rejects out-of-range concurrency before any request', async () => {
        const r = await runCli(cmd(files(1), ['--concurrency', '20']), { env, transport: { async send() { throw new Error('sent'); } } });
        expect(r.code).toBe(2);
        expect(r.calls).toEqual([]);
    });
});
