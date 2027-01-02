import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, test } from 'bun:test';
import type { HttpCall, HttpResult } from '../programs/api-client/policy.js';
import { runCli } from './run.js';
import { appleTransport, specViolation, type AppleWorld } from './test-support/apple-spec-mock.js';

const env = { APP_STORE_CONNECT_KEY_ID: 'TEST', APP_STORE_CONNECT_PRIVATE_KEY: 'local-test-material' };
const yes = ['--yes', '--confirm', 'APP'];
const event = ['event', 'submit', 'E', '--app-id', 'APP'];
const cpp = ['cpp', 'submit', 'CV', '--app-id', 'APP'];
const deepLink = 'example://page';
const expected = {
    targetId: 'CV', fields: { deepLink },
    localizations: {
        'en-US': {
            fields: { promotionalText: 'Text' },
            placements: { GROUP: [
                { placementType: 'APP_SCREENSHOT', imageId: 'A', fileSize: 100, specId: 'S', width: 20, height: 40 },
                { placementType: 'APP_SCREENSHOT', imageId: 'B', fileSize: 120, specId: 'S', width: 20, height: 40 },
            ] },
            screenshots: { APP_IPHONE_65: ['0123456789abcdef0123456789abcdef'] },
        },
    },
};
const ok = (data: unknown): HttpResult => ({ status: 200, headers: {}, data: { data } });
const link = (type: string, id: string) => ({ data: { type, id } });
const item = (relationships: Record<string, unknown>) => ({ type: 'reviewSubmissionItems', id: 'I', relationships });
const cppItem = item({ appCustomProductPageVersion: link('appCustomProductPageVersions', 'CV') });
const draft = { app: 'APP', state: 'READY_FOR_REVIEW' };

async function run(argv: string[], intercept?: (call: HttpCall) => HttpResult | undefined, world: AppleWorld = {}) {
    const base = appleTransport({
        apps: { APP: { events: ['E'] } }, cppVersions: { CV: { cpp: 'P' } }, cpps: { P: { app: 'APP' } },
        cppLocalizations: { L: { cppVersion: 'CV' } }, ...world,
    });
    const result = await runCli(argv, { env, sleep: async () => {}, transport: {
        async send(call) {
            const custom = specViolation(call) ?? intercept?.(call);
            if (custom) return custom;
            if (call.method === 'GET') {
                switch (call.url) {
                    case '/appCustomProductPageVersions/CV':
                        return ok({ id: 'CV', type: 'appCustomProductPageVersions', attributes: { deepLink },
                            relationships: { appCustomProductPage: link('appCustomProductPages', 'P') } });
                    case '/appCustomProductPageVersions/CV/appCustomProductPageLocalizations':
                        return ok([{ id: 'L', type: 'appCustomProductPageLocalizations', attributes: { locale: 'en-US', promotionalText: 'Text' } }]);
                    case '/appCustomProductPageLocalizations/L/placements':
                        return ok(['A', 'B'].map((id) => ({ id: 'P' + id, type: 'appAssetLibraryPlacements',
                            attributes: { placementType: 'APP_SCREENSHOT', placementGroup: 'GROUP', mediaType: 'IMAGE' },
                            relationships: { image: link('appAssetLibraryImages', id) } })));
                    case '/appAssetLibraryImages/A':
                    case '/appAssetLibraryImages/B':
                        return ok({ id: call.url.slice(-1), type: 'appAssetLibraryImages', attributes: {
                            fileSize: call.url.endsWith('A') ? 100 : 120, specId: 'S', imageAsset: { width: 20, height: 40 },
                        } });
                    case '/appCustomProductPageLocalizations/L/appScreenshotSets':
                        return ok([{ id: 'SET', type: 'appScreenshotSets', attributes: { screenshotDisplayType: 'APP_IPHONE_65' } }]);
                    case '/appScreenshotSets/SET/appScreenshots':
                        return ok([{ id: 'SC', type: 'appScreenshots', attributes: { sourceFileChecksum: '0123456789abcdef0123456789abcdef' } }]);
                }
            }
            return base.send(call);
        },
    } });
    return { ...result, writes: result.calls.filter((c) => c.method !== 'GET') };
}

describe('single-item submission', () => {
    test('mixed draft with app version blocks event submit', async () => {
        const r = await run([...event, ...yes], undefined, {
            reviewSubmissions: { MIXED: { ...draft, items: [{ id: 'I1', versionId: 'V' }, { id: 'I2', eventId: 'E' }] } },
        });
        expect(r.writes).toEqual([]);
        expect(r.code).toBe(3);
        expect(r.stderr).toContain('MIXED');
    });

    test('foreign CPP localization is checked and never written', async () => {
        const r = await run(['cpp', 'update-promo', 'L', '--promotional-text', 'Text', '--only-app', 'OTHER', '--yes']);
        expect(r.writes).toEqual([]);
        expect(r.calls.map((c) => c.url)).toContain('/appCustomProductPages/P');
        expect(r.code).toBe(2);
    });

    test('one manifest difference blocks submission before draft creation', async () => {
        const bad = { ...expected, fields: { deepLink: 'example://wrong' } };
        const r = await run([...cpp, '--expected', JSON.stringify(bad), ...yes]);
        expect(r.writes).toEqual([]);
        expect(r.stderr).toContain('fields.deepLink');
        expect(r.code).toBe(3);
    });

    test('matching manifest adds only the requested CPP version and rechecks before submit', async () => {
        const r = await run([...cpp, '--expected', JSON.stringify(expected), '--only-app', 'APP', ...yes]);
        expect(r.stderr).toBe('');
        expect(r.code).toBe(0);
        expect(r.writes.map((c) => c.url)).toEqual(['/reviewSubmissions', '/reviewSubmissionItems', '/reviewSubmissions/created-1']);
        expect(r.writes[1]?.data).toEqual({ data: { type: 'reviewSubmissionItems', relationships: {
            reviewSubmission: link('reviewSubmissions', 'created-1'), ...cppItem.relationships,
        } } });
        expect(r.calls.at(-2)?.url).toBe('/reviewSubmissions/created-1/items');
        expect(r.writes[2]?.data).toEqual({ data: { type: 'reviewSubmissions', id: 'created-1', attributes: { submitted: true } } });
        expect(r.calls.find((c) => c.url.endsWith('/placements'))?.params?.sort).toBe('placementGroupPosition');
    });
});

const itemIncludes = JSON.parse(readFileSync(new URL('./test-support/apple-openapi-paths.json', import.meta.url), 'utf8'))
    .paths['/reviewSubmissions/{id}/items'].include as string[];

const eventItem = item({ appEvent: link('appEvents', 'E') });
const versionItem = item({ appStoreVersion: link('appStoreVersions', 'V') });
const readyEvent = { reviewSubmissions: { EXISTING: { ...draft, items: [{ id: 'I', eventId: 'E' }] } } };
const apiFailure = (status: number): HttpResult => ({
    status, headers: {}, data: { errors: [{ status: String(status), code: 'TEST_ERROR', title: 'test error' }] },
});

describe('draft isolation and readback', () => {
    test('CPP deep link PATCH and independent readback must agree on version and value', async () => {
        const args = ['cpp', 'set-deep-link', 'CV', '--deep-link', deepLink];
        const dry = await run(args);
        expect(dry.calls).toEqual([]);
        expect(JSON.parse(dry.stdout).steps.map((s: HttpCall) => s.method)).toEqual(['PATCH', 'GET']);
        const good = await run([...args, '--yes']);
        expect(good.code).toBe(0);
        expect(good.calls.map((c) => c.method + ' ' + c.url)).toEqual(['PATCH /appCustomProductPageVersions/CV', 'GET /appCustomProductPageVersions/CV']);
        expect(good.writes[0]?.data).toEqual({ data: { type: 'appCustomProductPageVersions', id: 'CV', attributes: { deepLink } } });
        for (const data of [{ id: 'CV', attributes: { deepLink: 'example://other' } }, { id: 'CV' }, { id: 'OTHER', attributes: { deepLink } }]) {
            const bad = await run([...args, '--yes'], (c) => c.method === 'GET' ? ok({ type: 'appCustomProductPageVersions', ...data }) : undefined);
            expect(bad.code).toBe(3);
            expect(bad.stderr).toContain('deepLink');
            expect(bad.writes.length).toBe(1);
        }
    });

    test('list preserves version and event ids and adds CPP version ids', async () => {
        const r = await run(['review-submission', 'list', '--app-id', 'APP'], undefined, {
            reviewSubmissions: { LIST: { ...draft, platform: 'IOS', items: [
                { id: '1', eventId: 'E' }, { id: '2', versionId: 'V' }, { id: '3', cppVersionId: 'CV' },
            ] } },
        });
        expect(JSON.parse(r.stdout)).toEqual([{ id: 'LIST', state: 'READY_FOR_REVIEW', platform: 'IOS', items: [
            { id: '1', appEventId: 'E' }, { id: '2', appStoreVersionId: 'V' }, { id: '3', appCustomProductPageVersionId: 'CV' },
        ] }]);
        expect(r.calls.at(-1)?.params?.include).toBe(itemIncludes.join(','));
    });

    for (const [label, command, target] of [['event', event, eventItem], ['cpp', cpp, cppItem]] as const) {
        test(label + ' includes all item relationships and accepts missing linkage', async () => {
            const row = item({ ...target.relationships, appStoreVersion: { data: null },
                appStoreVersionExperiment: { links: {} }, subscriptionVersion: {} });
            const r = await run([...command, ...yes], (c) => c.url.endsWith('/items') ? ok([row]) : undefined, readyEvent);
            expect(r.code).toBe(0);
            expect(r.writes.map((c) => c.method)).toEqual(['PATCH']);
            expect(r.calls.filter((c) => c.url.endsWith('/items')).map((c) => c.params?.include))
                .toEqual([itemIncludes.join(','), itemIncludes.join(',')]);
        });

        test(label + ' rejects wrong target type or any additional linkage', async () => {
            const key = label === 'cpp' ? 'appCustomProductPageVersion' : 'appEvent';
            for (const row of [item({ [key]: link('apps', command[2]!) }), item({ [key]: { links: {} } }),
                item({ ...target.relationships, retentionMessageVersion: link('retentionMessageVersions', 'R') })]) {
                const r = await run([...command, ...yes], (c) => c.url.endsWith('/items') ? ok([row]) : undefined, readyEvent);
                expect(r.code).toBe(3);
                expect(r.writes).toEqual([]);
            }
        });

        test(label + ' foreign target without only-app exits 2', async () => {
            for (const flags of [[], yes]) {
                const r = await run([...command, ...flags], (c) => c.url === '/appEvents/E'
                    ? ok({ type: 'appEvents', id: 'E' }) : undefined,
                { cpps: { P: { app: 'OTHER' } }, apps: { APP: { events: [] } } });
                expect(r.code).toBe(2);
                expect(r.writes).toEqual([]);
            }
        });

        test(label + ' missing target or API failure without only-app exits 3', async () => {
            const path = label === 'cpp' ? '/appCustomProductPageVersions/CV' : '/appEvents/E';
            for (const flags of [[], yes]) for (const status of [404, 500]) {
                const r = await run([...command, ...flags], (c) => c.url === path ? apiFailure(status) : undefined,
                    { apps: { APP: { events: [] } } });
                expect(r.code).toBe(3);
                expect(JSON.parse(r.stderr).error.status).toBe(status);
                expect(r.writes).toEqual([]);
            }
        });

        test(label + ' only resumes exact target and checks twice, even without a manifest', async () => {
            const r = await run([...command, ...yes], (c) => c.url.endsWith('/items') ? ok([target]) : undefined, readyEvent);
            expect(r.code).toBe(0);
            expect(r.calls.filter((c) => c.url.endsWith('/items')).length).toBe(2);
            expect(r.writes.map((c) => c.method + ' ' + c.url)).toEqual(['PATCH /reviewSubmissions/EXISTING']);
        });

        test(label + ' rejects empty, foreign, unknown, multiple or mixed drafts without writes', async () => {
            for (const rows of [[], [versionItem], [item({})], [item({ appEvent: link('appEvents', 'OTHER') })],
                [target, versionItem], [item({ ...target.relationships, ...versionItem.relationships })]]) {
                const r = await run([...command, ...yes], (c) => c.url.endsWith('/items') ? ok(rows) : undefined, readyEvent);
                expect(r.code).toBe(3);
                expect(r.stderr).toContain('EXISTING');
                expect(r.writes).toEqual([]);
            }
            const multiple = await run([...command, ...yes], undefined, { reviewSubmissions: { ONE: draft, TWO: draft } });
            expect(multiple.stderr).toContain('ONE');
            expect(multiple.stderr).toContain('TWO');
            expect(multiple.writes).toEqual([]);
        });

        test(label + ' stops if the final read loses, adds or swaps an item', async () => {
            for (const rows of [[], [target, versionItem], [versionItem], [item({ [label === 'cpp' ? 'appCustomProductPageVersion' : 'appEvent']:
                link(label === 'cpp' ? 'appCustomProductPageVersions' : 'appEvents', 'WRONG') })]]) {
                let reads = 0;
                const r = await run([...command, ...yes], (c) => c.url.endsWith('/items') ? ok(++reads === 1 ? [target] : rows) : undefined, readyEvent);
                expect(reads).toBe(2);
                expect(r.code).toBe(3);
                expect(r.writes).toEqual([]);
            }
        });

        test(label + ' preview shows final item GET and PATCH without touching a placeholder or writing', async () => {
            const r = await run([...command, '--only-app', 'APP']);
            expect(r.code).toBe(0);
            expect(r.writes).toEqual([]);
            expect(r.calls.some((c) => c.url.includes('created-'))).toBe(false);
            const steps = JSON.parse(r.stdout).steps;
            expect(steps.at(-2).path.endsWith('/items')).toBe(true);
            expect(steps.at(-2).method).toBe('GET');
            expect(steps.at(-1).body.data.attributes.submitted).toBe(true);
        });
    }

    test('an additional item on page two or incomplete response blocks submission', async () => {
        const next = 'https://api.appstoreconnect.apple.com/v1/reviewSubmissions/EXISTING/items?cursor=2';
        for (const data of [{ data: [eventItem], links: { next } },
            { data: [eventItem], links: { next: next.replace('EXISTING', 'OTHER') } }, { data: [eventItem], meta: { paging: { total: 2 } } }, {}]) {
            const r = await run([...event, ...yes], (c) => {
                if (c.url === next) return ok([versionItem]);
                if (c.url.endsWith('/items')) return { status: 200, headers: {}, data };
                return undefined;
            }, readyEvent);
            expect(r.code).toBe(3);
            expect(r.stderr).toContain('EXISTING');
            expect(r.writes).toEqual([]);
            expect(r.calls.some((c) => c.url.includes('OTHER'))).toBe(false);
        }
        const r = await run([...cpp, ...yes], (c) => c.url === '/reviewSubmissions' ? ok(null) : undefined);
        expect(r.code).toBe(3);
        expect(r.writes).toEqual([]);
    });

    test('creation conflict only re-lists drafts to report the id and never falls back', async () => {
        let created = false;
        const r = await run([...cpp, ...yes], (c) => {
            if (c.url !== '/reviewSubmissions') return;
            if (c.method === 'POST') { created = true; return apiFailure(409); }
            if (created) return ok([{ id: 'CONCURRENT', type: 'reviewSubmissions', attributes: { state: 'READY_FOR_REVIEW' } }]);
            return undefined;
        });
        expect(r.code).toBe(3);
        expect(JSON.parse(r.stderr).error.status).toBe(409);
        expect(r.stderr).toContain('CONCURRENT');
        expect(r.writes.map((c) => c.url)).toEqual(['/reviewSubmissions']);
    });

    test('a nonempty new draft, wrong owner or missing creation id stops before adding anything', async () => {
        for (const reason of ['nonempty', 'owner', 'missing-id']) {
            const r = await run([...cpp, ...yes], (c) => {
                if (reason === 'nonempty' && c.url.endsWith('/items')) return ok([versionItem]);
                if (reason === 'owner' && c.url === '/reviewSubmissions/created-1') {
                    return ok({ id: 'created-1', type: 'reviewSubmissions', attributes: { state: 'READY_FOR_REVIEW' },
                        relationships: { app: link('apps', 'OTHER') } });
                }
                if (reason === 'missing-id' && c.method === 'POST') return ok({ type: 'reviewSubmissions' });
                return undefined;
            });
            expect(r.code).toBe(3);
            expect(r.stderr).toContain(reason === 'missing-id' ? '未返回 id' : 'created-1');
            expect(r.writes.map((c) => c.url)).toEqual(['/reviewSubmissions']);
        }
    });

    test('after creation errors report id, preserve auth failures, never retry or clean up', async () => {
        for (const fail of ['item', 'recheck', 'submit']) {
            let reads = 0;
            const r = await run([...event, ...yes], (c) => {
                if (fail === 'item' && c.url === '/reviewSubmissionItems') return apiFailure(409);
                if (fail === 'recheck' && c.url.endsWith('/items') && ++reads === 2) return ok([]);
                if (fail === 'submit' && c.method === 'PATCH') return apiFailure(401);
                return undefined;
            });
            expect(r.code).toBe(fail === 'submit' ? 4 : 3);
            expect(r.stderr).toContain('created-1');
            expect(r.writes.map((c) => c.method)).toEqual(fail === 'submit' ? ['POST', 'POST', 'PATCH'] : ['POST', 'POST']);
        }
    });
});

const dir = mkdtempSync(join(tmpdir(), 'ascli-single-'));
const file = join(dir, 'image.png');
writeFileSync(file, 'test');
const flag = ['--only-app', 'APP'];
const loc = ['--app-custom-product-page-localization-id', 'L'];
const group = ['--placement-group', 'GROUP'];
const create = ['placement', 'create', ...loc, ...group, '--placement-type', 'APP_SCREENSHOT', '--image-id', 'A'];
const order = ['placement', 'order', ...loc, ...group, '--placement-ids', '["P1","P2"]'];
const setLink = ['cpp', 'set-deep-link', 'CV', '--deep-link', deepLink];
const commands = [
    ['cpp', 'create', '--app-id', 'APP', '--name', 'Page', '--promotional-text', 'Text', '--cpp-image-path', file,
        '--template-shot-paths', JSON.stringify([file])],
    ['cpp', 'update-promo', 'L', '--promotional-text', 'Text'],
    ['screenshot', 'upload', ...loc, ...group, '--file', file],
    ['asset-library', 'upload-image', '--app-id', 'APP', '--file', file],
    create, order, ['placement', 'delete', 'P1'],
    ['creative-asset', 'set', '--type', 'header', ...loc, '--file', file],
    ['event', 'create', '--app-id', 'APP', '--badge', 'CHALLENGE', '--reference-name', 'Sample'],
    ['event', 'update', 'E', '--reference-name', 'Sample'],
    ['event-localization', 'create', '--event-id', 'E', '--locale', 'en-US', '--name', 'Name', '--short-description', 'Text'],
    ['event-localization', 'update', 'EL', '--name', 'Name'],
    ['version', 'update-localization', 'VL', '--description', 'Text'],
    ['version-localization', 'create', '--app-store-version-id', 'V', '--locale', 'en-US'],
    ['app-info-localization', 'update', 'IL', '--name', 'Name'],
    event, setLink, cpp,
];

function owned(c: HttpCall) {
    switch (c.url) {
        case '/appEventLocalizations/EL':
            return ok({ type: 'appEventLocalizations', id: 'EL', relationships: { appEvent: link('appEvents', 'E') } });
        case '/appInfoLocalizations/IL':
            return ok({ type: 'appInfoLocalizations', id: 'IL', relationships: { appInfo: link('appInfos', 'INFO') } });
        case '/appInfos/INFO':
            return ok({ type: 'appInfos', id: 'INFO', relationships: { app: link('apps', 'APP') } });
        case '/appAssetLibraryPlacements/P1':
        case '/appAssetLibraryPlacements/P2':
            return ok({ type: 'appAssetLibraryPlacements', id: c.url.slice(-2), attributes: { placementGroup: 'GROUP' },
                relationships: { appCustomProductPageLocalization: link('appCustomProductPageLocalizations', 'L') } });
        case '/apps/APP/assetLibrary':
            return ok({ type: 'appAssetLibraries', id: 'LIB' });
        case '/appAssetLibraries/LIB/images':
            return ok([{ type: 'appAssetLibraryImages', id: 'A' }]);
        case '/appAssetLibraryRefData':
            return ok([{ attributes: { placementProfileGroups: [{ placementProfileGroupId: 'GROUP' }] } }]);
    }
    return undefined;
}
const world = { versions: { V: { app: 'APP' } }, versionLocalizations: { VL: { version: 'V' } } };

describe('only-app', () => {
    for (const args of commands) {
        test(args.slice(0, 2).join(' ') + ' supports verified preview and blocks unavailable ownership', async () => {
            const dry = await run([...args, ...flag], owned, world);
            expect(dry.stderr).toBe('');
            expect(dry.code).toBe(0);
            expect(dry.writes).toEqual([]);
            expect(dry.calls.length).toBeGreaterThan(0);
            const plan = JSON.parse(dry.stdout);
            expect(plan.steps.some((s: HttpCall) => s.method === 'GET')).toBe(true);
            expect(plan.steps.some((s: HttpCall) => s.method !== 'GET')).toBe(true);
            const blocked = await run([...args, ...flag, ...yes], () => apiFailure(404), world);
            expect(blocked.code).toBe(3);
            expect(blocked.calls.length).toBeGreaterThan(0);
            expect(blocked.writes).toEqual([]);
        });
    }

    test('rejects inconsistent, duplicate, empty and unsupported scope flags', async () => {
        for (const args of [
            [...setLink, ...flag, '--only-app=OTHER'], [...cpp, '--only-app', 'OTHER', '--confirm', 'APP'],
            [...setLink, '--only-app='], ['version', 'submit', 'V', ...flag, '--confirm', 'APP'],
            ['event', 'create', '--app-id', 'OTHER', '--badge', 'CHALLENGE', '--reference-name', 'Sample', ...flag],
        ]) {
            const r = await run([...args, '--yes']);
            expect(r.code).toBe(2);
            expect(r.calls).toEqual([]);
        }
    });

    test('checking a foreign or missing parent never accepts the requested app as proof', async () => {
        const foreign = { ...world, versions: { V: { app: 'OTHER' } }, cpps: { P: { app: 'OTHER' } }, apps: { APP: { events: ['OTHER'] } } };
        for (const args of [commands[2]!, commands[7]!, commands[9]!, commands[10]!, commands[11]!, commands[12]!, commands[13]!,
            ['version-localization', 'update', 'VL', '--description', 'Text'], setLink, cpp, event,
            ['creative-asset', 'set', '--type', 'event-card', '--app-event-localization-id', 'EL', '--file', file],
            ['screenshot', 'upload', '--legacy', '--app-store-version-localization-id', 'VL', '--file', file, '--screenshot-display-type', 'APP_IPHONE_65']]) {
            const r = await run([...args, ...flag, ...yes], owned, foreign);
            expect(r.code).toBe(2);
            expect(r.writes).toEqual([]);
        }
        const missing = await run([...commands[14]!, ...flag, '--yes'], (c) => c.url === '/appInfos/INFO'
            ? ok({ id: 'INFO', type: 'appInfos', relationships: {} }) : owned(c));
        expect(missing.code).toBe(2);
        expect(missing.writes).toEqual([]);
    });

    test('a correct localization alone cannot authorize a foreign image or second placement', async () => {
        for (const [args, path] of [[create, '/appAssetLibraries/LIB/images'], [order, '/appAssetLibraryPlacements/P2']] as const) {
            const r = await run([...args, ...flag, ...yes], (c) => c.url === path ? ok(args === create
                ? [{ id: 'OTHER', type: 'appAssetLibraryImages' }]
                : { id: 'P2', type: 'appAssetLibraryPlacements', attributes: { placementGroup: 'GROUP' },
                    relationships: { appCustomProductPageLocalization: link('appCustomProductPageLocalizations', 'OTHER') } }) : owned(c));
            expect(r.code).toBe(2);
            expect(r.calls.at(-1)?.url).toBe(path);
            expect(r.writes).toEqual([]);
        }
    });

    test('creative treatment must trace to the requested app for both experiment APIs', async () => {
        const args = ['creative-asset', 'set', '--type', 'header', '--file', file, '--app-store-version-experiment-treatment-localization-id', 'TL', ...flag];
        for (const v2 of [false, true]) {
            for (const belongs of [false, true]) {
                const r = await run(args, (c) => {
                    switch (c.url) {
                        case '/appStoreVersionExperimentTreatmentLocalizations/TL':
                            return ok({ type: 'appStoreVersionExperimentTreatmentLocalizations', id: 'TL',
                                relationships: { appStoreVersionExperimentTreatment: link('appStoreVersionExperimentTreatments', 'T') } });
                        case '/appStoreVersionExperimentTreatments/T':
                            return ok({ type: 'appStoreVersionExperimentTreatments', id: 'T', relationships: {
                                [v2 ? 'appStoreVersionExperimentV2' : 'appStoreVersionExperiment']: link('appStoreVersionExperiments', 'X'),
                            } });
                        case '/appStoreVersionExperiments/X':
                            return ok({ type: 'appStoreVersionExperiments', id: 'X', relationships: { appStoreVersion: link('appStoreVersions', 'V') } });
                        case '/apps/APP/appStoreVersionExperimentsV2':
                            return ok([{ type: 'appStoreVersionExperiments', id: belongs ? 'X' : 'OTHER' }]);
                        default: return undefined;
                    }
                }, { versions: { V: { app: belongs ? 'APP' : 'OTHER' } } });
                expect(r.code).toBe(belongs ? 0 : 2);
                expect(r.writes).toEqual([]);
            }
        }
    });

    test('only-app and expected are CLI checks, never submitted as attributes', async () => {
        const r = await run([...commands[14]!, ...flag, '--yes'], owned);
        expect(r.code).toBe(0);
        expect(r.writes[0]?.data).toEqual({ data: { type: 'appInfoLocalizations', id: 'IL', attributes: { name: 'Name' } } });
        const catalog = JSON.parse((await run(['tools', '--json'])).stdout);
        expect(catalog.filter((row: { params: { properties?: { onlyApp?: unknown } } }) => row.params.properties?.onlyApp).length).toBe(18);
        for (const cmd of [cpp, event]) {
            const help = await run([...cmd.slice(0, 2), '--help']);
            expect(help.stdout).toContain('--expected');
            expect(help.stdout).toContain('--only-app');
            const noConfirm = await run([...cmd, '--yes']);
            expect(noConfirm.code).toBe(2);
            expect(noConfirm.calls).toEqual([]);
        }
    });
});

const eventExpected = {
    targetId: 'E',
    fields: {
        referenceName: 'Sample', badge: 'CHALLENGE', deepLink: 'example://event', purchaseRequirement: null,
        primaryLocale: 'en-US', priority: 'NORMAL', purpose: null, territorySchedules: [{ territories: ['USA'] }],
    },
    localizations: {
        'en-US': {
            fields: { name: 'Name', shortDescription: 'Text', longDescription: null },
            placements: { DEFAULT_PROFILE: [{ placementType: 'EVENT_CARD_ASSET', imageId: 'A', fileSize: 100, specId: 'S', width: 20, height: 40 }] },
            screenshots: { EVENT_DETAILS_PAGE: [{ imageId: 'OLD', fileSize: 80, width: 30, height: 60 }] },
        },
    },
};

function eventContent(c: HttpCall) {
    switch (c.url) {
        case '/appEvents/E':
            return ok({ type: 'appEvents', id: 'E', attributes: { eventState: 'DRAFT',
                referenceName: 'Sample', badge: 'CHALLENGE', deepLink: 'example://event', primaryLocale: 'en-US',
                priority: 'NORMAL', territorySchedules: [{ territories: ['USA'] }] } });
        case '/appEvents/E/localizations':
            return ok([{ type: 'appEventLocalizations', id: 'EL', attributes: { locale: 'en-US', name: 'Name', shortDescription: 'Text' } }]);
        case '/appEventLocalizations/EL/placements':
            return ok([{ type: 'appAssetLibraryPlacements', id: 'P', attributes: { placementType: 'EVENT_CARD_ASSET', placementGroup: 'DEFAULT_PROFILE' },
                relationships: { image: link('appAssetLibraryImages', 'A') } }]);
        case '/appEventLocalizations/EL/appEventScreenshots':
            return ok([{ type: 'appEventScreenshots', id: 'OLD',
                attributes: { appEventAssetType: 'EVENT_DETAILS_PAGE', fileSize: 80, imageAsset: { width: 30, height: 60 } } }]);
    }
    return undefined;
}

describe('expected content', () => {
    test('both documented manifests work as CLI input against the fixtures', async () => {
        const doc = readFileSync(new URL('../../docs/cli-usage.md', import.meta.url), 'utf8');
        const examples = [...doc.split('### 预期清单')[1]!.split('## 创意素材')[0]!.matchAll(/```json\n([\s\S]+?)\n```/g)];
        expect(examples.length).toBe(2);
        for (const [index, command] of [cpp, event].entries()) {
            const r = await run([...command, ...flag, '--expected', examples[index]![1]!], eventContent);
            expect(r.stderr).toBe('');
            expect(r.code).toBe(0);
            expect(r.writes).toEqual([]);
        }
    });

    test('event file covers schedule, text, placement and legacy image, then submits only that event', async () => {
        const manifest = join(dir, 'event.json');
        writeFileSync(manifest, JSON.stringify(eventExpected));
        const args = [...event, ...flag, '--expected', '@' + manifest];
        const preview = await run(args, eventContent);
        expect(preview.code).toBe(0);
        expect(preview.writes).toEqual([]);
        expect(preview.stdout).toContain('/appEventLocalizations/EL/appEventScreenshots');
        const good = await run([...args, ...yes], eventContent);
        expect(good.code).toBe(0);
        expect(good.writes.map((c) => c.method)).toEqual(['POST', 'POST', 'PATCH']);
        expect(good.writes[1]?.data).toEqual({ data: { type: 'reviewSubmissionItems', relationships: {
            reviewSubmission: link('reviewSubmissions', 'created-1'), appEvent: link('appEvents', 'E'),
        } } });
    });

    test('reports multiple differences including omitted nulls and image substitution', async () => {
        const bad = structuredClone(eventExpected);
        bad.fields.territorySchedules[0]!.territories = ['CAN'];
        bad.localizations['en-US'].screenshots.EVENT_DETAILS_PAGE[0]!.imageId = 'OTHER';
        bad.localizations['en-US'].fields.name = 'Different';
        Reflect.deleteProperty(bad.fields, 'purchaseRequirement');
        const r = await run([...event, '--expected', JSON.stringify(bad), ...yes], eventContent);
        expect(r.code).toBe(3);
        for (const path of ['territorySchedules[0].territories[0]', 'purchaseRequirement', 'fields.name', 'EVENT_DETAILS_PAGE[0].imageId']) {
            expect(r.stderr).toContain(path);
        }
        expect(r.writes).toEqual([]);
    });

    test('CPP order, checksum, explicit fields, extra online images and unknown manifest keys fail closed', async () => {
        const bad = structuredClone(expected);
        const en = bad.localizations['en-US'];
        en.placements.GROUP.reverse();
        en.screenshots.APP_IPHONE_65 = ['a'.repeat(32)];
        Reflect.deleteProperty(en, 'fields');
        const r = await run([...cpp, ...yes, '--expected', JSON.stringify({ ...bad, typo: 'unsupported' })]);
        expect(r.code).toBe(3);
        for (const path of ['GROUP[0].imageId', 'GROUP[1].imageId', 'APP_IPHONE_65[0]', 'en-US.fields', 'typo']) expect(r.stderr).toContain(path);
        expect(r.writes).toEqual([]);
        const partial = structuredClone(expected);
        partial.localizations['en-US'].placements.GROUP.pop();
        const extra = await run([...cpp, ...yes, '--expected', JSON.stringify(partial)]);
        expect(extra.stderr).toContain('GROUP[1]');
        expect(extra.writes).toEqual([]);
    });

    test('additional language on page two cannot be hidden by --limit', async () => {
        const path = '/appCustomProductPageVersions/CV/appCustomProductPageLocalizations';
        const next = 'https://api.appstoreconnect.apple.com/v1' + path + '?cursor=2';
        const row = (id: string, locale: string) => ({ id, type: 'appCustomProductPageLocalizations', attributes: { locale, promotionalText: 'Text' } });
        const r = await run([...cpp, ...yes, '--expected', JSON.stringify(expected), '--limit', '1'], (c) => {
            if (c.url === path) return { status: 200, headers: {}, data: { data: [row('L', 'en-US')], links: { next } } };
            if (c.url === next) return ok([row('L2', 'fr-FR')]);
            return undefined;
        });
        expect(r.stderr).toContain('localizations.fr-FR');
        expect(r.writes).toEqual([]);
    });

    test('missing checksum or dimensions, video and malformed list cannot look like an empty image group', async () => {
        for (const [path, data] of [
            ['/appScreenshotSets/SET/appScreenshots', [{ type: 'appScreenshots', id: 'SC', attributes: {} }]],
            ['/appAssetLibraryImages/A', { id: 'A', type: 'appAssetLibraryImages', attributes: { specId: 'S', fileSize: 100 } }],
            ['/appCustomProductPageLocalizations/L/placements', [{ type: 'appAssetLibraryPlacements', id: 'P', attributes: { mediaType: 'VIDEO' } }]],
            ['/appCustomProductPageLocalizations/L/placements', null],
        ] as const) {
            const r = await run([...cpp, ...yes, '--expected', JSON.stringify(expected)], (c) => c.url === path ? ok(data) : undefined);
            expect(r.code).toBe(3);
            expect(r.writes).toEqual([]);
        }
    });

    test('changed content after adding the item leaves a recoverable draft without submitting', async () => {
        let reads = 0;
        const r = await run([...event, ...yes, '--expected', JSON.stringify(eventExpected)], (c) => {
            if (c.url === '/appEvents/E' && ++reads > 1) return ok({ type: 'appEvents', id: 'E', attributes: { badge: 'PREMIERE' } });
            return eventContent(c);
        });
        expect(r.code).toBe(3);
        expect(r.stderr).toContain('fields.badge');
        expect(r.stderr).toContain('created-1');
        expect(r.writes.map((c) => c.method)).toEqual(['POST', 'POST']);
    });

    test('empty, invalid and duplicate flags do not disable comparison', async () => {
        for (const value of ['', '[]', '{', 'null', '@' + join(dir, 'missing.json')]) {
            const r = await run([...event, ...yes, '--expected', value]);
            expect(r.code).toBe(2);
            expect(r.calls).toEqual([]);
        }
        const dup = await run([...cpp, ...yes, '--expected', '{}', '--expected', JSON.stringify(expected)]);
        expect(dup.code).toBe(2);
        expect(dup.calls).toEqual([]);
    });
});

describe('conditional writes', () => {
    test('CPP creation preview includes conditional cleanup and no real writes', async () => {
        const r = await run([...commands[0]!, ...flag]);
        expect(r.writes).toEqual([]);
        const steps = JSON.parse(r.stdout).steps as { method: string; path: string; note?: string }[];
        const rollback = steps.filter((s) => s.note?.includes('回滚'));
        expect(rollback.map((s) => s.method)).toEqual(['GET', 'GET', 'GET', 'DELETE', 'DELETE', 'DELETE']);
        expect(rollback.at(-1)?.path).toContain('/appAssetLibraryImages/');
    });

    test('placement deletion rejects a conflicting linked image before DELETE', async () => {
        const r = await run(['placement', 'delete', 'P1', ...flag, ...yes], (c) => {
            if (c.url === '/appAssetLibraryPlacements/P1') return ok({ id: 'P1', type: 'appAssetLibraryPlacements',
                relationships: { appCustomProductPageLocalization: link('appCustomProductPageLocalizations', 'L'),
                    image: link('appAssetLibraryImages', 'OTHER') } });
            return owned(c);
        });
        expect(r.writes).toEqual([]);
        expect(r.code).toBe(2);
        expect(r.stderr).toContain('OTHER');
    });
});

describe('submission and replacement guards', () => {
    test('foreign old image blocks replacement before any write', async () => {
        const r = await run(['creative-asset', 'set', '--type', 'header', ...loc, '--file', file,
            '--replace-existing', 'true', '--delete-old-image', 'true', ...flag, ...yes], (c) => {
            if (c.url === '/appAssetLibraryRefData') return ok([{ attributes: {
                placementProfileGroups: [{ placementProfileGroupId: 'DEFAULT_PROFILE' }],
                placementTypes: [{ placementTypeId: 'PRODUCT_PAGE_HEADER_ASSET', acceptsAssetCategories: ['CREATIVE_ASSETS'],
                    specMappings: [{ placementGroupId: 'DEFAULT_PROFILE', specs: ['S'] }] }],
            } }]);
            if (c.url.endsWith('/L/placements')) return ok([{ id: 'OLD', type: 'appAssetLibraryPlacements',
                relationships: { image: link('appAssetLibraryImages', 'FOREIGN') } }]);
            if (c.url === '/appAssetLibraryImages/FOREIGN/placements') return ok([{ id: 'OLD', type: 'appAssetLibraryPlacements' }]);
            return owned(c);
        });
        expect(r.writes).toEqual([]);
        expect(r.code).toBe(2);
        expect(r.stderr).toContain('FOREIGN');
    });

    test('REMOVED sole item blocks submission', async () => {
        const r = await run([...event, ...yes], (c) => c.url.endsWith('/items')
            ? ok([{ ...eventItem, attributes: { state: 'REMOVED' } }]) : undefined, readyEvent);
        expect(r.code).toBe(3);
        expect(r.writes).toEqual([]);
    });

    test('duplicate screenshot display type exits 3 even when checksums match', async () => {
        const r = await run([...cpp, '--expected', JSON.stringify(expected), ...yes], (c) => {
            if (c.url.endsWith('/appScreenshotSets')) return ok(['FIRST', 'SET'].map((id) => ({
                id, type: 'appScreenshotSets', attributes: { screenshotDisplayType: 'APP_IPHONE_65' },
            })));
            if (c.url === '/appScreenshotSets/FIRST/appScreenshots') return ok([]);
            return undefined;
        });
        expect(r.code).toBe(3);
        expect(r.stderr).toContain('截图组重复：APP_IPHONE_65');
        expect(r.writes).toEqual([]);
    });
});
