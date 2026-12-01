import { describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import type { HttpCall, HttpResult } from '../programs/api-client/policy.js';
import { isTransientError, mapLimit, semaphore } from '../programs/assets/library.js';
import { runCli } from './run.js';
import { specViolation } from './test-support/apple-spec-mock.js';

const env = { APP_STORE_CONNECT_KEY_ID: 'TEST', APP_STORE_CONNECT_PRIVATE_KEY: 'local-test-material' };
const group = 'IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE';
const reference = { placementProfileGroups: [{ placementProfileGroupId: group }], placementTypes: [{
    placementTypeId: 'APP_SCREENSHOT', acceptsAssetCategories: ['APP_SCREENSHOTS_AND_PREVIEWS'],
    specMappings: [{ placementGroupId: group, specs: ['spec-1'] }],
}], imageSpecs: [{ specId: 'spec-1' }],
features: [{ featureId: 'CUSTOM_PRODUCT_PAGES', placementPolicies: [{ placementType: 'APP_SCREENSHOT', groupLimits: [{ groupIds: [group], maxCount: 10 }] }] }] };
const ok = (data: unknown, status = 200): HttpResult => ({ status, headers: {}, data: { data } });
const fail = (status: number, headers: Record<string, string> = {}): HttpResult => ({ status, headers, data: { errors: [{ status: String(status), code: 'E', title: 'e' }] } });
const noSleep = async () => {};
const netError = () => Object.assign(new Error('socket connection was closed unexpectedly'), { code: 'ECONNRESET' });

function files(n: number) {
    const dir = mkdtempSync(join(tmpdir(), 'batch-upload-'));
    return Array.from({ length: n }, (_, i) => { const f = join(dir, `${i + 1}.png`); writeFileSync(f, `img-${i + 1}`); return f; });
}

/** 本地 S3 替身：failFirst 里的路径第一次 PUT 回 503。 */
async function sink(failFirst: string[] = []) {
    const puts: string[] = [];
    const failed = new Set<string>();
    const server = createServer((req, res) => {
        req.on('data', () => {});
        req.on('end', () => {
            const path = req.url ?? '';
            puts.push(path);
            if (failFirst.includes(path) && !failed.has(path)) { failed.add(path); res.writeHead(503).end(); return; }
            res.writeHead(200).end();
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { url, puts, stop: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

type Hook = (call: HttpCall, w: World) => HttpResult | undefined | Promise<HttpResult | undefined>;
interface World { calls: HttpCall[]; reserves: number; placements: { id: string; image: string }[]; maxActive: number; polls: Record<string, number> }

/** 模拟 Apple。readyAfter[n] = IMAGE-n 第几次 GET 才处理完。placements 跨多次运行保留（续传测试用）。 */
function apple(sinkUrl: string, opts: { readyAfter?: Record<number, number>; hook?: Hook; placements?: { id: string; image: string }[]; startImage?: number } = {}) {
    const w: World = { calls: [], reserves: 0, placements: opts.placements ?? [], maxActive: 0, polls: {} };
    let image = opts.startImage ?? 0, active = 0, seq = 0;
    const transport = { async send(call: HttpCall): Promise<HttpResult> {
        w.calls.push(call);
        const invalid = specViolation(call);
        if (invalid) return invalid;
        const hooked = await opts.hook?.(call, w);
        if (hooked) return hooked;
        const u = call.url;
        if (u === '/appCustomProductPageLocalizations/LOC') return ok({ id: 'LOC', relationships: { appCustomProductPageVersion: { data: { id: 'V' } } } });
        if (u === '/appCustomProductPageVersions/V') return ok({ id: 'V', relationships: { appCustomProductPage: { data: { id: 'CPP' } } } });
        if (u === '/appCustomProductPages/CPP') return ok({ id: 'CPP', relationships: { app: { data: { id: 'APP' } } } });
        if (u === '/apps/APP') return ok({ id: 'APP', attributes: { primaryLocale: 'en-US' } });
        if (u === '/apps/APP/assetLibrary') return ok({ id: 'LIB' });
        if (u === '/appAssetLibraryRefData') return ok([{ id: 'ref', attributes: reference }]);
        if (u === '/appCustomProductPageLocalizations/LOC/placements') {
            const img = (call.params as any)?.['filter[image]'];
            return ok(w.placements.filter((p) => !img || p.image === img).map((p) => ({ id: p.id, relationships: { image: { data: { type: 'appAssetLibraryImages', id: p.image } } } })));
        }
        if (u === '/appAssetLibraryImages' && call.method === 'POST') {
            w.reserves++; active++; w.maxActive = Math.max(w.maxActive, active);
            await new Promise((r) => setTimeout(r, 3));
            const id = ++image;
            return ok({ id: `IMAGE-${id}`, attributes: { uploadOperations: [{ method: 'PUT', url: `${sinkUrl}/${id}` }] } }, 201);
        }
        const m = /^\/appAssetLibraryImages\/(IMAGE-(\d+))$/.exec(u);
        if (m && call.method === 'PATCH') { active--; return ok({ id: m[1] }); }
        if (m && call.method === 'GET') {
            w.polls[m[1]!] = (w.polls[m[1]!] ?? 0) + 1;
            const need = opts.readyAfter?.[Number(m[2])] ?? 1;
            return ok({ id: m[1], attributes: w.polls[m[1]!]! >= need ? { state: 'PREPARE_FOR_SUBMISSION', specId: 'spec-1' } : { state: 'UPLOAD_COMPLETE' } });
        }
        if (call.method === 'DELETE') {
            const pm = /^\/appAssetLibraryPlacements\/(.+)$/.exec(u);
            if (pm) w.placements = w.placements.filter((p) => p.id !== pm[1]);
            return { status: 204, headers: {}, data: undefined };
        }
        if (u === '/appAssetLibraryPlacements' && call.method === 'POST') {
            const img = (call.data as any).data.relationships.image.data.id;
            const id = `P${++seq}-${img}`;
            w.placements.push({ id, image: img });
            return ok({ id }, 201);
        }
        if (u === '/appAssetLibraryPlacementOrderingRequests') return ok({ id: 'ORDER' }, 201);
        if (u === '/appCustomProductPages' && call.method === 'POST') return { status: 201, headers: {}, data: { data: { id: 'CPP' }, included: [{ type: 'appCustomProductPageLocalizations', id: 'LOC' }] } };
        if (u === '/appCustomProductPages/CPP/appCustomProductPageVersions') return ok([]);
        throw new Error(`unexpected ${call.method} ${u}`);
    } };
    return { transport, w };
}

const cmd = (paths: string[], extra: string[] = []) => ['screenshot', 'upload', '--app-id', 'APP', '--app-custom-product-page-localization-id', 'LOC',
    '--placement-group', group, '--image-paths', JSON.stringify(paths), ...extra, '--yes'];
const count = (calls: HttpCall[], method: string, url: string | RegExp) =>
    calls.filter((c) => c.method === method && (typeof url === 'string' ? c.url === url : url.test(c.url))).length;
const detail = (stderr: string) => { const e = JSON.parse(stderr).error; try { return JSON.parse(e.detail ?? e.message); } catch { return e.detail ?? e.message; } };
const sha = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex');

describe('screenshot upload batch: speed', () => {
    test('waiting for processing does not hold upload slots; placements follow input order', async () => {
        const s = await sink();
        try {
            const paths = files(6);
            // IMAGE-1 要等到第 4 张开始上传后才处理完：如果等待占着名额（并发 2），第 4 张永远开始不了，会超时失败
            const { transport, w } = apple(s.url, { hook: (call, world) => {
                if (call.method === 'GET' && call.url === '/appAssetLibraryImages/IMAGE-1' && world.reserves < 4) return ok({ id: 'IMAGE-1', attributes: { state: 'UPLOAD_COMPLETE' } });
                return undefined;
            } });
            const r = await runCli(cmd(paths, ['--concurrency', '2', '--wait-timeout-seconds', '30']), { env, transport, sleep: async () => { await new Promise((res) => setTimeout(res, 1)); } });
            expect(r.stderr).toBe('');
            expect(r.code).toBe(0);
            expect(w.maxActive).toBe(2);
            const order = w.calls.find((c) => c.url === '/appAssetLibraryPlacementOrderingRequests')!;
            const orderedImages = (order.data as any).data.relationships.orderedPlacements.data.map((p: any) => w.placements.find((x) => x.id === p.id)!.image);
            expect(orderedImages).toEqual(['IMAGE-1', 'IMAGE-2', 'IMAGE-3', 'IMAGE-4', 'IMAGE-5', 'IMAGE-6']);
            const firstPlacement = w.calls.findIndex((c) => c.url === '/appAssetLibraryPlacements');
            const lastPoll = w.calls.map((c) => c.method === 'GET' && /^\/appAssetLibraryImages\//.test(c.url)).lastIndexOf(true);
            expect(firstPlacement).toBeGreaterThan(lastPoll);
            expect(JSON.parse(r.stdout).timings.concurrency).toBe(2);
        } finally { await s.stop(); }
    });

    test('semaphore never exceeds its limit, even across hand-offs', async () => {
        const slot = semaphore(1);
        let active = 0, max = 0;
        const jobs: Promise<void>[] = [];
        const job = () => { jobs.push(slot(async () => { active++; max = Math.max(max, active); await Promise.resolve(); active--; })); };
        job(); job();
        // 在不同的微任务时刻插入新任务，覆盖"旧持有者已释放、排队者还没醒"的空档
        for (let k = 0; k < 8; k++) {
            let p = Promise.resolve();
            for (let j = 0; j < k; j++) p = p.then(() => {});
            p.then(job);
        }
        await new Promise((res) => setTimeout(res, 20));
        await Promise.all(jobs);
        expect(jobs).toHaveLength(10);
        expect(max).toBe(1);
    });
});

describe('screenshot upload batch: retries', () => {
    test('S3 PUT 503 and commit 503 are retried; polling network error is retried', async () => {
        const s = await sink(['/1']);
        try {
            let patchFailed = false, getFailed = false;
            const { transport, w } = apple(s.url, { hook: (call) => {
                if (call.method === 'PATCH' && !patchFailed) { patchFailed = true; return fail(503); }
                if (call.method === 'GET' && call.url === '/appAssetLibraryImages/IMAGE-1' && !getFailed) { getFailed = true; throw netError(); }
                return undefined;
            } });
            const r = await runCli(cmd(files(1)), { env, transport, sleep: noSleep });
            expect(r.stderr).toBe('');
            expect(r.code).toBe(0);
            expect(s.puts).toEqual(['/1', '/1']);
            expect(count(w.calls, 'PATCH', '/appAssetLibraryImages/IMAGE-1')).toBe(2);
            expect(w.reserves).toBe(1);
        } finally { await s.stop(); }
    });

    test('4xx on commit is not retried and the reserved image is deleted', async () => {
        const s = await sink();
        try {
            const { transport, w } = apple(s.url, { hook: (call) => (call.method === 'PATCH' ? fail(422) : undefined) });
            const r = await runCli(cmd(files(1)), { env, transport, sleep: noSleep });
            expect(r.code).not.toBe(0);
            expect(count(w.calls, 'PATCH', /IMAGE/)).toBe(1);
            expect(w.reserves).toBe(1);
            expect(count(w.calls, 'DELETE', '/appAssetLibraryImages/IMAGE-1')).toBe(1);
        } finally { await s.stop(); }
    });

    test('polling 503 is retried only by the client policy, and Retry-After > 60s stops at once', async () => {
        const s = await sink();
        try {
            const a = apple(s.url, { hook: (call) => (call.method === 'GET' && call.url === '/appAssetLibraryImages/IMAGE-1' ? fail(503) : undefined) });
            await runCli(cmd(files(1)), { env, transport: a.transport, sleep: noSleep });
            expect(count(a.w.calls, 'GET', '/appAssetLibraryImages/IMAGE-1')).toBe(4); // 1 + client 重试 3 次，不再乘外层
            const b = apple(s.url, { hook: (call) => (call.method === 'GET' && call.url === '/appAssetLibraryImages/IMAGE-1' ? fail(429, { 'retry-after': '120' }) : undefined) });
            await runCli(cmd(files(1)), { env, transport: b.transport, sleep: noSleep });
            expect(count(b.w.calls, 'GET', '/appAssetLibraryImages/IMAGE-1')).toBe(1);
        } finally { await s.stop(); }
    });

    test('error classification: 4xx and local file errors are not transient', () => {
        for (const status of [400, 401, 403, 404, 409, 422]) expect(isTransientError({ status, message: 'timeout of 1ms exceeded' })).toBe(false);
        expect(isTransientError({ status: 429, code: 'RETRY_AFTER' })).toBe(false);
        expect(isTransientError(Object.assign(new Error('ENOENT: /tmp/network/socket.png'), { code: 'ENOENT' }))).toBe(false);
        expect(isTransientError({ status: 503 })).toBe(true);
        expect(isTransientError(netError())).toBe(true);
    });

    test('a lost placement response is looked up, ignoring placements that existed before', async () => {
        const s = await sink();
        try {
            let dropped = false;
            const { transport, w } = apple(s.url, {
                placements: [{ id: 'P-OLD', image: 'IMAGE-OLD' }],
                hook: (call, world) => {
                    // 模拟 filter[image] 没生效：回查结果里也带着旧的 P-OLD
                    if (call.method === 'GET' && call.url.endsWith('/placements') && (call.params as any)?.['filter[image]']) {
                        return ok(world.placements.map((p) => ({ id: p.id, relationships: { image: { data: { type: 'appAssetLibraryImages', id: p.image } } } })));
                    }
                    if (call.url === '/appAssetLibraryPlacements' && call.method === 'POST' && !dropped) {
                        dropped = true;
                        const img = (call.data as any).data.relationships.image.data.id;
                        world.placements.push({ id: `P-LOST-${img}`, image: img });
                        throw netError();
                    }
                    return undefined;
                },
            });
            // 回查必须选本次丢了响应的 P-LOST，而不是调用前就有的 P-OLD
            const r = await runCli(cmd(files(1)), { env, transport, sleep: noSleep });
            expect(r.stderr).toBe('');
            expect(r.code).toBe(0);
            expect(count(w.calls, 'POST', '/appAssetLibraryPlacements')).toBe(1);
            expect(JSON.parse(r.stdout).orderedPlacementIds).toEqual(['P-OLD', 'P-LOST-IMAGE-1']);
        } finally { await s.stop(); }
    });

    test('lookup never claims a placement of another image created by a parallel worker', async () => {
        const s = await sink();
        try {
            let failed = false;
            const { transport, w } = apple(s.url, { hook: (call, world) => {
                if (call.method === 'GET' && call.url.endsWith('/placements') && (call.params as any)?.['filter[image]']) {
                    return ok(world.placements.map((p) => ({ id: p.id, relationships: { image: { data: { type: 'appAssetLibraryImages', id: p.image } } } })));
                }
                if (call.url === '/appAssetLibraryPlacements' && (call.data as any).data.relationships.image.data.id === 'IMAGE-2' && !failed) { failed = true; return fail(503); }
                return undefined;
            } });
            const r = await runCli(cmd(files(2), ['--concurrency', '2']), { env, transport, sleep: noSleep });
            expect(r.stderr).toBe('');
            expect(r.code).toBe(0);
            expect(w.placements.map((p) => p.image).sort()).toEqual(['IMAGE-1', 'IMAGE-2']);
            const ordered = JSON.parse(r.stdout).orderedPlacementIds as string[];
            expect(ordered.map((id) => w.placements.find((p) => p.id === id)!.image)).toEqual(['IMAGE-1', 'IMAGE-2']);
        } finally { await s.stop(); }
    });

    test('polling backs off 2s → 3s → 4.5s → 6.75s → 10s', async () => {
        const s = await sink();
        try {
            const sleeps: number[] = [];
            const { transport } = apple(s.url, { readyAfter: { 1: 7 } });
            const r = await runCli(cmd(files(1)), { env, transport, sleep: async (ms) => { sleeps.push(ms); } });
            expect(r.code).toBe(0);
            expect(sleeps).toEqual([2000, 3000, 4500, 6750, 10000, 10000]);
        } finally { await s.stop(); }
    });

    test('commit retried after a lost response accepts 409 once the image left AWAITING_UPLOAD', async () => {
        const s = await sink();
        try {
            let patches = 0;
            const { transport, w } = apple(s.url, { hook: (call) => {
                if (call.method === 'PATCH') { patches++; return patches === 1 ? fail(503) : fail(409); }
                return undefined;
            } });
            const r = await runCli(cmd(files(1)), { env, transport, sleep: noSleep });
            expect(r.stderr).toBe('');
            expect(r.code).toBe(0);
            expect(patches).toBe(2);
            expect(count(w.calls, 'DELETE', /IMAGE/)).toBe(0);
        } finally { await s.stop(); }
    });
});

describe('screenshot upload batch: failure handling', () => {
    test('processing timeout without --state: no placements, new images cleaned up', async () => {
        const s = await sink();
        try {
            const { transport, w } = apple(s.url, { readyAfter: { 2: Infinity } });
            const r = await runCli(cmd(files(3), ['--wait-timeout-seconds', '10']), { env, transport, sleep: noSleep });
            expect(r.code).not.toBe(0);
            expect(r.stderr).toContain('仍在处理');
            expect(count(w.calls, 'POST', '/appAssetLibraryPlacements')).toBe(0);
            expect(w.calls.filter((c) => c.method === 'DELETE').map((c) => c.url).sort())
                .toEqual(['/appAssetLibraryImages/IMAGE-1', '/appAssetLibraryImages/IMAGE-2', '/appAssetLibraryImages/IMAGE-3']);
        } finally { await s.stop(); }
    });

    test('spec mismatch: old placements untouched, new images deleted (replace-existing)', async () => {
        const s = await sink();
        try {
            const { transport, w } = apple(s.url, { placements: [{ id: 'P-OLD', image: 'IMAGE-OLD' }], hook: (call) => {
                if (call.method === 'GET' && call.url === '/appAssetLibraryImages/IMAGE-2') return ok({ id: 'IMAGE-2', attributes: { state: 'PREPARE_FOR_SUBMISSION', specId: 'wrong-spec' } });
                return undefined;
            } });
            const r = await runCli(cmd(files(2), ['--replace-existing', 'true', '--confirm', 'APP']), { env, transport, sleep: noSleep });
            expect(r.code).toBe(2);
            expect(count(w.calls, 'DELETE', '/appAssetLibraryPlacements/P-OLD')).toBe(0);
            expect(count(w.calls, 'POST', '/appAssetLibraryPlacements')).toBe(0);
            expect(w.calls.filter((c) => c.method === 'DELETE').map((c) => c.url).sort()).toEqual(['/appAssetLibraryImages/IMAGE-1', '/appAssetLibraryImages/IMAGE-2']);
        } finally { await s.stop(); }
    });

    test('a failing placement stops new placement writes and reports every created one', async () => {
        const s = await sink();
        try {
            const { transport, w } = apple(s.url, { hook: (call) => {
                if (call.url === '/appAssetLibraryPlacements' && (call.data as any).data.relationships.image.data.id === 'IMAGE-2') return fail(422);
                return undefined;
            } });
            const r = await runCli(cmd(files(5), ['--concurrency', '1']), { env, transport, sleep: noSleep });
            expect(r.code).not.toBe(0);
            const d = detail(r.stderr);
            expect(d.createdPlacementIds).toEqual(['P1-IMAGE-1']);
            expect(count(w.calls, 'POST', '/appAssetLibraryPlacements')).toBe(2);
            await new Promise((res) => setTimeout(res, 20));
            expect(count(w.calls, 'POST', '/appAssetLibraryPlacements')).toBe(2);
        } finally { await s.stop(); }
    });

    test('mapLimit waits for in-flight work before rejecting', async () => {
        const done: number[] = [];
        await expect(mapLimit([1, 2, 3, 4], 2, async (n) => {
            if (n === 1) throw new Error('boom');
            await new Promise((res) => setTimeout(res, 10));
            done.push(n);
            return n;
        })).rejects.toThrow('boom');
        expect(done).toEqual([2]);
    });

    test('cpp create rolls back every image of a partly failed batch', async () => {
        const s = await sink();
        try {
            const paths = files(3);
            const { transport, w } = apple(s.url, { hook: (call) => (call.method === 'PATCH' && call.url === '/appAssetLibraryImages/IMAGE-2' ? fail(422) : undefined) });
            const r = await runCli(['cpp', 'create', '--app-id', 'APP', '--name', 'X', '--promotional-text', 'hi', '--cpp-image-path', paths[0]!,
                '--template-shot-paths', JSON.stringify(paths.slice(1)), '--placement-group', group, '--yes'], { env, transport, sleep: noSleep });
            expect(r.code).not.toBe(0);
            const deleted = w.calls.filter((c) => c.method === 'DELETE').map((c) => c.url);
            expect(deleted).toContain('/appCustomProductPages/CPP');
            for (const id of ['IMAGE-1', 'IMAGE-2', 'IMAGE-3']) expect(deleted).toContain(`/appAssetLibraryImages/${id}`);
        } finally { await s.stop(); }
    });
});

describe('screenshot upload batch: --state', () => {
    const stateFile = () => join(mkdtempSync(join(tmpdir(), 'state-')), 'nested', 'upload.json');

    test('keeps images on failure; the rerun reuses them and only uploads what is missing', async () => {
        const s = await sink();
        try {
            const paths = files(3);
            const state = stateFile();
            const first = apple(s.url, { readyAfter: { 3: Infinity } });
            const r1 = await runCli(cmd(paths, ['--wait-timeout-seconds', '10', '--state', state]), { env, transport: first.transport, sleep: noSleep });
            expect(r1.code).not.toBe(0);
            expect(first.w.calls.some((c) => c.method === 'DELETE')).toBe(false);
            const saved = JSON.parse(readFileSync(state, 'utf8'));
            expect(saved.libraryId).toBe('LIB');
            expect(Object.values(saved.images).map((v: any) => v.imageId).sort()).toEqual(['IMAGE-1', 'IMAGE-2', 'IMAGE-3']);

            const second = apple(s.url);
            const r2 = await runCli(cmd(paths, ['--state', state]), { env, transport: second.transport, sleep: noSleep });
            expect(r2.stderr).toBe('');
            expect(r2.code).toBe(0);
            expect(second.w.reserves).toBe(0);
            expect(second.w.placements.map((p) => p.image)).toEqual(['IMAGE-1', 'IMAGE-2', 'IMAGE-3']);
        } finally { await s.stop(); }
    });

    test('a changed file or a deleted (404) image is uploaded again', async () => {
        const s = await sink();
        try {
            const paths = files(2);
            const state = stateFile();
            const r1 = await runCli(cmd(paths, ['--state', state]), { env, transport: apple(s.url).transport, sleep: noSleep });
            expect(r1.code).toBe(0);
            writeFileSync(paths[0]!, 'edited');
            const second = apple(s.url, { startImage: 10, hook: (call) => (call.method === 'GET' && call.url === '/appAssetLibraryImages/IMAGE-2' ? fail(404) : undefined) });
            const r2 = await runCli(cmd(paths, ['--state', state, '--replace-existing', 'true', '--confirm', 'APP']), { env, transport: second.transport, sleep: noSleep });
            expect(r2.stderr).toBe('');
            expect(r2.code).toBe(0);
            expect(second.w.reserves).toBe(2);
            const saved = JSON.parse(readFileSync(state, 'utf8'));
            expect(saved.images[paths[0]!].sha256).toBe(sha(paths[0]!));
            expect(saved.images[paths[0]!].imageId).not.toBe('IMAGE-1');
        } finally { await s.stop(); }
    });

    test('rerun after a partial placement failure does not duplicate placements', async () => {
        const s = await sink();
        try {
            const paths = files(2);
            const state = stateFile();
            const placements: { id: string; image: string }[] = [];
            const first = apple(s.url, { placements, hook: (call) => {
                if (call.url === '/appAssetLibraryPlacements' && (call.data as any).data.relationships.image.data.id === 'IMAGE-2') return fail(409);
                return undefined;
            } });
            const r1 = await runCli(cmd(paths, ['--state', state, '--concurrency', '1']), { env, transport: first.transport, sleep: noSleep });
            expect(r1.code).not.toBe(0);
            expect(detail(r1.stderr).hint).toContain('重跑同一命令');
            const second = apple(s.url, { placements: first.w.placements });
            const r2 = await runCli(cmd(paths, ['--state', state]), { env, transport: second.transport, sleep: noSleep });
            expect(r2.stderr).toBe('');
            expect(r2.code).toBe(0);
            expect(second.w.placements.map((p) => p.image)).toEqual(['IMAGE-1', 'IMAGE-2']);
            expect(JSON.parse(r2.stdout).reusedPlacementIds).toEqual(['P1-IMAGE-1']);
        } finally { await s.stop(); }
    });

    test('rerun after a parallel partial failure keeps --image-paths order', async () => {
        const s = await sink();
        try {
            const paths = files(3);
            const state = stateFile();
            const first = apple(s.url, { placements: [{ id: 'P-OLD', image: 'IMAGE-OLD' }], hook: (call) => {
                if (call.url === '/appAssetLibraryPlacements' && (call.data as any).data.relationships.image.data.id === 'IMAGE-1') return fail(409);
                return undefined;
            } });
            const r1 = await runCli(cmd(paths, ['--state', state, '--concurrency', '3']), { env, transport: first.transport, sleep: noSleep });
            expect(r1.code).not.toBe(0);
            const second = apple(s.url, { placements: first.w.placements });
            const r2 = await runCli(cmd(paths, ['--state', state]), { env, transport: second.transport, sleep: noSleep });
            expect(r2.stderr).toBe('');
            expect(r2.code).toBe(0);
            const ordered = JSON.parse(r2.stdout).orderedPlacementIds as string[];
            expect(ordered.map((id) => second.w.placements.find((p) => p.id === id)!.image)).toEqual(['IMAGE-OLD', 'IMAGE-1', 'IMAGE-2', 'IMAGE-3']);
        } finally { await s.stop(); }
    });

    test('a FAILED image from the state file is uploaded again', async () => {
        const s = await sink();
        try {
            const paths = files(1);
            const state = stateFile();
            const r1 = await runCli(cmd(paths, ['--state', state]), { env, transport: apple(s.url).transport, sleep: noSleep });
            expect(r1.code).toBe(0);
            const second = apple(s.url, { startImage: 10, hook: (call) => (call.method === 'GET' && call.url === '/appAssetLibraryImages/IMAGE-1'
                ? ok({ id: 'IMAGE-1', attributes: { state: 'FAILED' } }) : undefined) });
            const r2 = await runCli(cmd(paths, ['--state', state, '--replace-existing', 'true', '--confirm', 'APP']), { env, transport: second.transport, sleep: noSleep });
            expect(r2.stderr).toBe('');
            expect(r2.code).toBe(0);
            expect(second.w.reserves).toBe(1);
            expect(JSON.parse(readFileSync(state, 'utf8')).images[paths[0]!].imageId).toBe('IMAGE-11');
        } finally { await s.stop(); }
    });

    test('a failed preflight leaves no state file behind and does not touch another library\'s file', async () => {
        const s = await sink();
        try {
            const fresh = stateFile();
            const { transport } = apple(s.url);
            const r = await runCli(['screenshot', 'upload', '--app-id', 'WRONG', '--app-custom-product-page-localization-id', 'LOC', '--placement-group', group,
                '--image-paths', JSON.stringify(files(1)), '--state', fresh, '--yes'], { env, transport, sleep: noSleep });
            expect(r.code).toBe(2);
            expect(existsSync(fresh)).toBe(false);
            expect(existsSync(join(fresh, '..'))).toBe(false);

            const other = join(mkdtempSync(join(tmpdir(), 'state-other-')), 'other.json');
            const content = JSON.stringify({ version: 2, libraryId: 'OTHER-LIB', images: {} });
            writeFileSync(other, content);
            const r2 = await runCli(cmd(files(1), ['--state', other]), { env, transport: apple(s.url).transport, sleep: noSleep });
            expect(r2.code).toBe(2);
            expect(readFileSync(other, 'utf8')).toBe(content);
        } finally { await s.stop(); }
    });

    test('a broken state file or wrong library is rejected before any request', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'state-bad-'));
        const bad = join(dir, 'bad.json');
        writeFileSync(bad, JSON.stringify({ version: 2, images: null }));
        const r = await runCli(cmd(files(1), ['--state', bad]), { env, transport: { async send() { throw new Error('sent'); } } });
        expect(r.code).toBe(2);
        expect(r.calls).toEqual([]);
        // 上级是普通文件：同样在任何请求前拒绝
        const underFile = await runCli(cmd(files(1), ['--state', join(bad, 'sub', 'x.json')]), { env, transport: { async send() { throw new Error('sent'); } } });
        expect(underFile.code).toBe(2);
        expect(underFile.calls).toEqual([]);

        const s = await sink();
        try {
            const other = join(dir, 'other.json');
            writeFileSync(other, JSON.stringify({ version: 2, libraryId: 'OTHER-LIB', images: {} }));
            const { transport, w } = apple(s.url);
            const r2 = await runCli(cmd(files(1), ['--state', other]), { env, transport, sleep: noSleep });
            expect(r2.code).toBe(2);
            expect(w.reserves).toBe(0);
            expect(existsSync(other)).toBe(true);
        } finally { await s.stop(); }
    });

    test('rejects out-of-range concurrency before any request', async () => {
        const r = await runCli(cmd(files(1), ['--concurrency', '20']), { env, transport: { async send() { throw new Error('sent'); } } });
        expect(r.code).toBe(2);
        expect(r.calls).toEqual([]);
    });
});
