import { CliUsage } from './output.js';
import { bindConfirm, type BindReader } from './safety.js';

export const ONLY_APP_TOOLS = new Set([
    'appstore_create_cpp', 'appstore_update_cpp_promo', 'appstore_set_cpp_deep_link', 'appstore_submit_cpp',
    'appstore_upload_screenshots', 'appstore_upload_asset_library_image', 'appstore_create_asset_placement',
    'appstore_order_asset_placements', 'appstore_delete_asset_placement', 'appstore_set_creative_asset',
    'appstore_create_event', 'appstore_update_event', 'appstore_create_event_localization',
    'appstore_update_event_localization', 'appstore_submit_event', 'appstore_update_version_localization',
    'appstore_create_version_localization', 'appstore_update_app_info_localization',
]);

type Resource = { id: string; type: string; relationships?: Record<string, { data?: Resource | null }> };
const enc = encodeURIComponent;

// Confirm chains read a single resource at a time. Never accept linkage from a different record.
function checkedReader(reader: BindReader): BindReader {
    return {
        async get(path, params) {
            const response = await reader.get(path, params) as { data?: Resource };
            const [, type, id, collection] = path.split('/');
            if (!collection && (!response.data || response.data.type !== type || response.data.id !== decodeURIComponent(id!))) {
                throw new CliUsage(`--only-app 无法确认目标资源 ${path}`);
            }
            if (type === 'appAssetLibraryPlacements' && response.data?.relationships?.appStoreVersionLocalization?.data
                && response.data.relationships.appCustomProductPageLocalization?.data) {
                throw new CliUsage(`--only-app 无法唯一确认 placement ${id} 的归属`);
            }
            if (collection === 'assetLibrary' && response.data?.type !== 'appAssetLibraries') {
                throw new CliUsage(`--only-app 无法确认素材库 ${path}`);
            }
            if (collection === 'images' && (!Array.isArray(response.data) || response.data.some((row) => row.type !== 'appAssetLibraryImages'))) {
                throw new CliUsage(`--only-app 无法确认素材库图片 ${path}`);
            }
            for (const rel of String(params?.include ?? '').split(',')) {
                const target = response.data?.relationships?.[rel]?.data;
                const expected = rel === 'image' ? 'appAssetLibraryImages' : rel === 'appStoreVersionExperimentV2'
                    ? 'appStoreVersionExperiments' : rel + 's';
                if (target != null && (!target.id || target.type !== expected)) throw new CliUsage(`--only-app 无法确认 ${path} 的 ${rel}`);
            }
            return response;
        },
        async getAll(path, params) {
            const rows = await reader.getAll(path, params) as Resource[];
            const type = path.endsWith('/appStoreVersionExperimentsV2') ? 'appStoreVersionExperiments' : path.split('/').at(-1);
            if (rows.some((row) => !row.id || row.type !== type)) throw new CliUsage(`--only-app 无法确认列表 ${path}`);
            return rows;
        },
    };
}

/** Reuse the high-risk binding chains for normal writes as well. All reads go into the preview. */
export async function verifyOnlyApp(name: string, args: Record<string, unknown>, app: string, reader: BindReader) {
    if (!ONLY_APP_TOOLS.has(name) || (args.appId !== undefined && args.appId !== app)) {
        throw new CliUsage('--only-app 无法确认目标 app');
    }
    const checked = checkedReader(reader);
    const verify = async (tool: string, input: Record<string, unknown>) => {
        const gate = await bindConfirm(tool, input, app, checked);
        if (!gate.ok) throw new CliUsage(`--only-app ${app}: ${gate.message}`);
    };
    switch (name) {
        case 'appstore_create_cpp':
        case 'appstore_create_event':
        case 'appstore_upload_asset_library_image':
            await checked.get(`/apps/${enc(app)}`);
            return;
        case 'appstore_update_app_info_localization': {
            const response = await checked.get(`/appInfoLocalizations/${enc(String(args.appInfoLocalizationId))}`,
                { include: 'appInfo' }) as { data: Resource };
            const info = response.data.relationships?.appInfo?.data;
            if (!info) throw new CliUsage('--only-app 无法确认 appInfo');
            const parent = await checked.get(`/appInfos/${enc(info.id)}`, { include: 'app' }) as { data: Resource };
            if (parent.data.relationships?.app?.data?.id !== app) throw new CliUsage('--only-app 与 appInfo 归属不符');
            return;
        }
        case 'appstore_update_version_localization':
            return verify('appstore_upload_screenshots', { appStoreVersionLocalizationId: args.localizationId });
        case 'appstore_create_version_localization':
            return verify('appstore_submit_for_review', { versionId: args.appStoreVersionId });
        case 'appstore_update_cpp_promo':
            return verify('appstore_upload_screenshots', { appCustomProductPageLocalizationId: args.localeId });
        case 'appstore_set_cpp_deep_link':
            return verify('appstore_submit_cpp', { ...args, appId: app });
        case 'appstore_create_event_localization':
        case 'appstore_update_event':
            return verify('appstore_submit_event', { ...args, appId: app });
        case 'appstore_update_event_localization':
            return verify('appstore_set_creative_asset', { appEventLocalizationId: args.localizationId });
        case 'appstore_create_asset_placement':
            // The image is checked against this app's library in createAssetPlacement.
            return verify('appstore_upload_screenshots', args);
        default:
            // orderAssetPlacements also checks every id against the bound localization and group.
            return verify(name, args);
    }
}
