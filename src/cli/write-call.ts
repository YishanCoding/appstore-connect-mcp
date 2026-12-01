import { AppStoreConnectClient } from '../programs/api-client/client.js';
import { AscHttpError } from '../programs/api-client/policy.js';
import { ReviewSubmissionManager } from '../programs/review-submissions/review-submission-manager.js';
import { buildCppCreateBody, CppManager, detachCppPlacements } from '../programs/cpp/index.js';
import { CppPreflightError } from '../programs/cpp/cpp-manager.js';
import {
    assertReadableFiles,
    commitScreenshotBody,
    reserveScreenshotBody,
    screenshotSetBody,
    uploadScreenshot,
} from '../mcp/tools/versions/screenshots.js';
import { CliUsage } from './output.js';
import type { HttpMethod } from './meta.js';
import { createHash } from 'crypto';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'fs';
import { dirname, resolve as resolvePath } from 'path';
import { BatchUploadError, commitImageBody, DEFAULT_IMAGE_WAIT_MS, DEFAULT_UPLOAD_CONCURRENCY, getReference, isNetworkError, isTransientError, libraryIdForApp, mapLimit, orderBody, placementBody, reserveImageBody, retryTransient, screenshotLimit, targetOf, uploadImage, uploadImages, validateGroup } from '../programs/assets/library.js';
import type { UploadedImage } from '../programs/assets/library.js';

export interface Step {
    method: HttpMethod | 'PUT';
    path: string;
    body: unknown;
    params?: Record<string, unknown>;
    /** Present on upload steps whose URL and byte range come from the reserve response. */
    note?: string;
    offset?: string;
    length?: string;
}

export interface WritePreview {
    dry_run: true;
    method: HttpMethod | 'PUT' | null;
    path: string | null;
    body: unknown;
    steps: Step[];
}

export class PartialBatch extends Error {
    constructor(readonly payload: { total: number; succeeded: number; failed: number; results: unknown[] }) {
        super('批量更新有失败项，已成功的项见 stdout');
        this.name = 'PartialBatch';
    }
}

export class ExportFailed extends Error {
    constructor(readonly payload: unknown) {
        super('导出有失败项');
        this.name = 'ExportFailed';
    }
}

interface Ctx {
    execute: boolean;
    client: AppStoreConnectClient | null;
    steps: Step[];
}

function defined(fields: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
        if (value !== undefined) out[key] = value;
    }
    return out;
}

function enc(value: unknown): string {
    return encodeURIComponent(String(value ?? ''));
}

function patchBody(type: string, id: string, attributes: Record<string, unknown>) {
    return { data: { type, id, attributes: defined(attributes) } };
}

function createBody(
    type: string,
    attributes: Record<string, unknown> | undefined,
    relationship?: { key: string; type: string; id: unknown }
) {
    const data: Record<string, unknown> = { type };
    if (attributes && Object.keys(defined(attributes)).length) data.attributes = defined(attributes);
    if (relationship) {
        data.relationships = {
            [relationship.key]: { data: { type: relationship.type, id: relationship.id } },
        };
    }
    return { data };
}

async function read(ctx: Ctx, path: string, params?: Record<string, unknown>): Promise<any> {
    ctx.steps.push({ method: 'GET', path, body: null, params });
    if (!ctx.client) throw new CliUsage('这条命令要先读取资源才能确定请求');
    return ctx.client.get(path, params);
}

function submissionManager(ctx: Ctx): ReviewSubmissionManager {
    return new ReviewSubmissionManager({
        preview: !ctx.execute,
        get: (path, params) => read(ctx, path, params),
        getAllPages: async (path, params) => {
            ctx.steps.push({ method: 'GET', path, body: null, params });
            if (!ctx.client) throw new CliUsage('这条命令要先读取资源才能确定请求');
            return ctx.client.getAllPages(path, params);
        },
        post: (path, body) => write(ctx, 'POST', path, body),
        patch: (path, body) => write(ctx, 'PATCH', path, body),
    });
}

async function write(ctx: Ctx, method: Exclude<HttpMethod, 'GET'>, path: string, body: unknown): Promise<any> {
    ctx.steps.push({ method, path, body: body ?? null });
    if (!ctx.execute) return undefined;
    if (!ctx.client) throw new CliUsage('没有可用的客户端');
    if (method === 'POST') return ctx.client.post(path, body);
    if (method === 'PATCH') return ctx.client.patch(path, body);
    await ctx.client.delete(path, body ?? undefined);
    return undefined;
}

/** One conditional PUT per reserved file. The real URL, part count, and byte range come from uploadOperations. */
function plannedUploadStep(): Step {
    return {
        method: 'PUT',
        path: '{uploadOperations[i].url}',
        body: null,
        note: '由 reserve 响应决定；i 从 0 到 uploadOperations.length - 1',
        offset: '{uploadOperations[i].offset}',
        length: '{uploadOperations[i].length}',
    };
}

function isNotFound(error: unknown): boolean {
    return error instanceof AscHttpError && error.status === 404;
}

function previewFrom(steps: Step[]): WritePreview {
    const primary = steps.find((step) => step.method !== 'GET') ?? steps[0];
    return {
        dry_run: true,
        method: primary?.method ?? null,
        path: primary?.path ?? null,
        body: primary?.body ?? null,
        steps,
    };
}

const VERSION_LOC_FIELDS = ['description', 'keywords', 'promotionalText', 'whatsNew', 'marketingUrl', 'supportUrl'] as const;
const APP_INFO_FIELDS = ['name', 'subtitle', 'privacyChoicesUrl', 'privacyPolicyText', 'privacyPolicyUrl'] as const;
const EVENT_FIELDS = ['referenceName', 'badge', 'eventState', 'deepLink', 'purchaseRequirement', 'primaryLocale', 'territorySchedules'] as const;
const REVIEW_DETAIL_FIELDS = [
    'contactFirstName', 'contactLastName', 'contactPhone', 'contactEmail',
    'demoAccountName', 'demoAccountPassword', 'demoAccountRequired', 'notes',
] as const;

function pick(args: Record<string, any>, keys: readonly string[]): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const key of keys) if (args[key] !== undefined) out[key] = args[key];
    return out;
}

/** Reads the operation may perform while planning. Writes are only sent when execute is true. */
export async function runWrite(client: AppStoreConnectClient | null, name: string, args: Record<string, any>, execute: boolean): Promise<unknown> {
    const ctx: Ctx = { execute, client, steps: [] };
    const result = await dispatch(ctx, name, args);
    if (!execute) return previewFrom(ctx.steps);
    return result;
}

async function dispatch(ctx: Ctx, name: string, args: Record<string, any>): Promise<unknown> {
    switch (name) {
        case 'appstore_update_build_beta_detail': {
            const body = patchBody('buildBetaDetails', args.buildBetaDetailId, pick(args, ['autoNotifyEnabled', 'internalBuildState', 'externalBuildState']));
            const response = await write(ctx, 'PATCH', `/buildBetaDetails/${enc(args.buildBetaDetailId)}`, body);
            return response?.data ?? response;
        }
        case 'appstore_respond_to_review':
            return respondToReview(ctx, args.reviewId, args.responseBody);
        case 'appstore_delete_review_response':
            return deleteReviewResponse(ctx, args.reviewId);
        case 'appstore_create_version': {
            const body = createBody('appStoreVersions', { platform: args.platform, versionString: args.versionString }, { key: 'app', type: 'apps', id: args.appId });
            const response = await write(ctx, 'POST', '/appStoreVersions', body);
            return response?.data ?? response;
        }
        case 'appstore_submit_for_review':
            return submissionManager(ctx).submit('appStoreVersion', args.versionId, args.appId);
        case 'appstore_cancel_review':
            return submissionManager(ctx).cancel(args);
        case 'appstore_create_phased_release': {
            const body = createBody(
                'appStoreVersionPhasedReleases',
                { phasedReleaseState: 'ACTIVE' },
                { key: 'appStoreVersion', type: 'appStoreVersions', id: args.versionId }
            );
            const response = await write(ctx, 'POST', '/appStoreVersionPhasedReleases', body);
            return response?.data ?? response;
        }
        case 'appstore_update_phased_release': {
            const body = patchBody('appStoreVersionPhasedReleases', args.phasedReleaseId, { phasedReleaseState: args.phasedReleaseState });
            const response = await write(ctx, 'PATCH', `/appStoreVersionPhasedReleases/${enc(args.phasedReleaseId)}`, body);
            return response?.data ?? response;
        }
        case 'appstore_delete_phased_release':
            await write(ctx, 'DELETE', `/appStoreVersionPhasedReleases/${enc(args.phasedReleaseId)}`, null);
            return { success: true, deleted: args.phasedReleaseId };
        case 'appstore_release_version': {
            const body = createBody('appStoreVersionReleaseRequests', undefined, { key: 'appStoreVersion', type: 'appStoreVersions', id: args.versionId });
            const response = await write(ctx, 'POST', '/appStoreVersionReleaseRequests', body);
            return response?.data ?? response;
        }
        case 'appstore_upsert_review_detail':
            return upsertReviewDetail(ctx, args);
        case 'appstore_update_version_localization': {
            const body = patchBody('appStoreVersionLocalizations', args.localizationId, pick(args, VERSION_LOC_FIELDS));
            const response = await write(ctx, 'PATCH', `/appStoreVersionLocalizations/${enc(args.localizationId)}`, body);
            return response?.data ?? response;
        }
        case 'appstore_create_version_localization': {
            const body = createBody(
                'appStoreVersionLocalizations',
                { locale: args.locale, ...pick(args, ['description', 'keywords', 'promotionalText', 'whatsNew']) },
                { key: 'appStoreVersion', type: 'appStoreVersions', id: args.appStoreVersionId }
            );
            const response = await write(ctx, 'POST', '/appStoreVersionLocalizations', body);
            return response?.data ?? response;
        }
        case 'appstore_batch_update_version_localizations':
            return runBatch(ctx, args.updates, (update) => {
                const { localizationId, ...fields } = update;
                return write(ctx, 'PATCH', `/appStoreVersionLocalizations/${enc(localizationId)}`, patchBody('appStoreVersionLocalizations', localizationId, pick(fields, VERSION_LOC_FIELDS)));
            }, (update) => update.localizationId);
        case 'appstore_update_app_info_localization': {
            const body = patchBody('appInfoLocalizations', args.appInfoLocalizationId, pick(args, APP_INFO_FIELDS));
            const response = await write(ctx, 'PATCH', `/appInfoLocalizations/${enc(args.appInfoLocalizationId)}`, body);
            return response?.data ?? response;
        }
        case 'appstore_batch_update_app_info_localizations':
            return runBatch(ctx, args.updates, (update) => {
                const { appInfoLocalizationId, ...fields } = update;
                return write(ctx, 'PATCH', `/appInfoLocalizations/${enc(appInfoLocalizationId)}`, patchBody('appInfoLocalizations', appInfoLocalizationId, pick(fields, APP_INFO_FIELDS)));
            }, (update) => update.appInfoLocalizationId);
        case 'appstore_upload_screenshots':
            return args.legacy ? uploadScreenshots(ctx, args) : uploadLibraryScreenshots(ctx, args);
        case 'appstore_upload_asset_library_image':
            return uploadLibraryImage(ctx, args);
        case 'appstore_create_asset_placement':
            return createAssetPlacement(ctx, args);
        case 'appstore_order_asset_placements':
            return orderAssetPlacements(ctx, args);
        case 'appstore_delete_asset_placement':
            await write(ctx, 'DELETE', `/appAssetLibraryPlacements/${enc(args.placementId)}`, null);
            return { success: true, placementId: args.placementId };
        case 'appstore_delete_asset_library_image':
            return deleteLibraryImage(ctx, args.imageId);
        case 'appstore_set_creative_asset':
            return setCreativeAsset(ctx, args);
        case 'appstore_remove_creative_asset':
            return removeCreativeAsset(ctx, args);
        case 'appstore_delete_screenshot_set':
            return deleteScreenshotSet(ctx, args.screenshotSetId);
        case 'appstore_create_cpp':
            return createCpp(ctx, args);
        case 'appstore_update_cpp_promo': {
            const body = patchBody('appCustomProductPageLocalizations', args.localeId, { promotionalText: args.promotionalText });
            const response = await write(ctx, 'PATCH', `/appCustomProductPageLocalizations/${enc(args.localeId)}`, body);
            return response?.data ?? response;
        }
        case 'appstore_delete_cpp': {
            if (!ctx.execute) {
                ctx.steps.push({ method: 'GET', path: `/appCustomProductPages/${enc(args.cppId)}/appCustomProductPageVersions`, body: null });
                ctx.steps.push({ method: 'GET', path: '/appCustomProductPageVersions/{versionId}/appCustomProductPageLocalizations', body: null });
                ctx.steps.push({ method: 'GET', path: '/appCustomProductPageLocalizations/{localizationId}/placements', body: null });
                ctx.steps.push({ method: 'DELETE', path: '/appAssetLibraryPlacements/{placementId}', body: null, note: '先删 placement：CPP 删除后残留的 INACTIVE placement 无法再删，图片会卡在素材库' });
                await write(ctx, 'DELETE', `/appCustomProductPages/${enc(args.cppId)}`, null);
                return;
            }
            const detachedPlacementIds = await detachCppPlacements(ctx.client!, args.cppId);
            await write(ctx, 'DELETE', `/appCustomProductPages/${enc(args.cppId)}`, null);
            return { success: true, deleted: args.cppId, detachedPlacementIds };
        }
        case 'appstore_create_event': {
            const body = createBody('appEvents', pick(args, EVENT_FIELDS), { key: 'app', type: 'apps', id: args.appId });
            const response = await write(ctx, 'POST', '/appEvents', body);
            return response?.data ?? response;
        }
        case 'appstore_update_event': {
            const body = patchBody('appEvents', args.eventId, pick(args, EVENT_FIELDS));
            const response = await write(ctx, 'PATCH', `/appEvents/${enc(args.eventId)}`, body);
            return response?.data ?? response;
        }
        case 'appstore_delete_event':
            await write(ctx, 'DELETE', `/appEvents/${enc(args.eventId)}`, null);
            return { success: true, deleted: args.eventId };
        case 'appstore_create_event_localization': {
            const body = createBody(
                'appEventLocalizations',
                pick(args, ['locale', 'name', 'shortDescription', 'longDescription', 'promotionalText']),
                { key: 'appEvent', type: 'appEvents', id: args.eventId }
            );
            const response = await write(ctx, 'POST', '/appEventLocalizations', body);
            return response?.data ?? response;
        }
        case 'appstore_update_event_localization': {
            const body = patchBody('appEventLocalizations', args.localizationId, pick(args, ['name', 'shortDescription', 'longDescription', 'promotionalText']));
            const response = await write(ctx, 'PATCH', `/appEventLocalizations/${enc(args.localizationId)}`, body);
            return response?.data ?? response;
        }
        case 'appstore_submit_event':
            return submissionManager(ctx).submit('appEvent', args.eventId, args.appId);
        case 'appstore_invite_user': {
            const body = createBody('userInvitations', {
                email: args.email,
                firstName: args.firstName,
                lastName: args.lastName,
                roles: args.roles,
                allAppsVisible: args.allAppsVisible ?? false,
                provisioningAllowed: args.provisioningAllowed ?? false,
            });
            await write(ctx, 'POST', '/userInvitations', body);
            return { success: true };
        }
        case 'appstore_remove_user':
            await write(ctx, 'DELETE', `/users/${enc(args.userId)}`, null);
            return { success: true, deleted: args.userId };
        case 'appstore_update_user_roles': {
            const body = patchBody('users', args.userId, { roles: args.roles });
            await write(ctx, 'PATCH', `/users/${enc(args.userId)}`, body);
            return { success: true };
        }
        case 'appstore_add_build_to_beta_group': {
            const body = { data: [{ type: 'builds', id: args.buildId }] };
            await write(ctx, 'POST', `/betaGroups/${enc(args.betaGroupId)}/relationships/builds`, body);
            return { success: true };
        }
        case 'appstore_remove_build_from_beta_group': {
            const body = { data: [{ type: 'builds', id: args.buildId }] };
            await write(ctx, 'DELETE', `/betaGroups/${enc(args.betaGroupId)}/relationships/builds`, body);
            return { success: true };
        }
        case 'appstore_add_beta_tester': {
            const body = createBody('betaTesters', pick(args, ['email', 'firstName', 'lastName']));
            (body.data as { relationships?: unknown }).relationships = {
                betaGroups: { data: (args.betaGroupIds as string[]).map((groupId) => ({ type: 'betaGroups', id: groupId })) },
            };
            await write(ctx, 'POST', '/betaTesters', body);
            return { success: true };
        }
        case 'appstore_upsert_beta_localization':
            return upsertBetaLocalization(ctx, args);
        default:
            throw new CliUsage(`未实现的写命令: ${name}`);
    }
}

async function respondToReview(ctx: Ctx, reviewId: string, responseBody: string) {
    let existingId: string | undefined;
    try {
        const existing = await read(ctx, `/customerReviews/${enc(reviewId)}/response`);
        existingId = existing?.data?.id;
    } catch (error) {
        if (!isNotFound(error)) throw error;
    }
    if (existingId) {
        const body = patchBody('customerReviewResponses', existingId, { responseBody });
        await write(ctx, 'PATCH', `/customerReviewResponses/${enc(existingId)}`, body);
    } else {
        const body = createBody('customerReviewResponses', { responseBody }, { key: 'review', type: 'customerReviews', id: reviewId });
        await write(ctx, 'POST', '/customerReviewResponses', body);
    }
    return { success: true, reviewId };
}

async function deleteReviewResponse(ctx: Ctx, reviewId: string) {
    let existingId: string | undefined;
    try {
        const existing = await read(ctx, `/customerReviews/${enc(reviewId)}/response`);
        existingId = existing?.data?.id;
    } catch (error) {
        if (!isNotFound(error)) throw error;
    }
    if (existingId) await write(ctx, 'DELETE', `/customerReviewResponses/${enc(existingId)}`, null);
    return { success: true };
}

async function upsertReviewDetail(ctx: Ctx, args: Record<string, any>) {
    const attributes = pick(args, REVIEW_DETAIL_FIELDS);
    let existingId: string | undefined;
    try {
        const existing = await read(ctx, `/appStoreVersions/${enc(args.versionId)}/appStoreReviewDetail`);
        existingId = existing?.data?.id;
    } catch (error) {
        if (!isNotFound(error)) throw error;
    }
    if (existingId) {
        const body = patchBody('appStoreReviewDetails', existingId, attributes);
        const response = await write(ctx, 'PATCH', `/appStoreReviewDetails/${enc(existingId)}`, body);
        return response?.data ?? response;
    }
    const body = createBody('appStoreReviewDetails', attributes, { key: 'appStoreVersion', type: 'appStoreVersions', id: args.versionId });
    const response = await write(ctx, 'POST', '/appStoreReviewDetails', body);
    return response?.data ?? response;
}

async function deleteScreenshotSet(ctx: Ctx, screenshotSetId: string) {
    const setResp = await read(ctx, `/appScreenshotSets/${enc(screenshotSetId)}`, { include: 'appScreenshots' });
    const screenshotIds: string[] = (setResp?.data?.relationships?.appScreenshots?.data || []).map((shot: { id: string }) => shot.id);
    for (const shotId of screenshotIds) await write(ctx, 'DELETE', `/appScreenshots/${enc(shotId)}`, null);
    await write(ctx, 'DELETE', `/appScreenshotSets/${enc(screenshotSetId)}`, null);
    return { success: true, screenshotSetId, deletedScreenshots: screenshotIds.length };
}

async function uploadLibraryImage(ctx: Ctx, args: Record<string, any>) {
    if (!ctx.execute) {
        ctx.steps.push({ method: 'GET', path: `/apps/${enc(args.appId)}/assetLibrary`, body: null });
        ctx.steps.push({ method: 'POST', path: '/appAssetLibraryImages', body: reserveImageBody('{assetLibraryId}', args.file, args.category) });
        ctx.steps.push(plannedUploadStep());
        ctx.steps.push({ method: 'PATCH', path: '/appAssetLibraryImages/{reservedId}', body: commitImageBody('{reservedId}') });
        ctx.steps.push({ method: 'GET', path: '/appAssetLibraryImages/{reservedId}', body: null, note: '轮询直到 specId 和终态可用' });
        return;
    }
    const libraryId = await libraryIdForApp(ctx.client!, args.appId);
    return uploadImage(ctx.client!, libraryId, args.file, args.category);
}

async function appForTarget(client: AppStoreConnectClient, args: Record<string, any>): Promise<string> {
    const t = targetOf(args);
    if (t.key === 'appStoreVersionLocalization') {
        const loc = await client.get<any>(`/appStoreVersionLocalizations/${enc(t.id)}`, { include: 'appStoreVersion' });
        const versionId = loc.data?.relationships?.appStoreVersion?.data?.id;
        if (!versionId) throw new CliUsage('版本本地化没有 appStoreVersion 关系');
        const version = await client.get<any>(`/appStoreVersions/${enc(versionId)}`, { include: 'app' });
        const appId = version.data?.relationships?.app?.data?.id;
        if (!appId) throw new CliUsage('版本没有 app 关系');
        return appId;
    }
    if (t.key === 'appEventLocalization') {
        const loc = await client.get<any>(`/appEventLocalizations/${enc(t.id)}`, { include: 'appEvent' });
        const eventId = loc.data?.relationships?.appEvent?.data?.id;
        if (!eventId) throw new CliUsage('活动本地化没有 appEvent 关系');
        return findAppContaining(client, 'appEvents', eventId);
    }
    if (t.key === 'appStoreVersionExperimentTreatmentLocalization') {
        const loc = await client.get<any>(`/appStoreVersionExperimentTreatmentLocalizations/${enc(t.id)}`, { include: 'appStoreVersionExperimentTreatment' });
        const treatmentId = loc.data?.relationships?.appStoreVersionExperimentTreatment?.data?.id;
        if (!treatmentId) throw new CliUsage('实验本地化没有 treatment 关系');
        const treatment = await client.get<any>(`/appStoreVersionExperimentTreatments/${enc(treatmentId)}`, { include: 'appStoreVersionExperiment,appStoreVersionExperimentV2' });
        const experimentId = treatment.data?.relationships?.appStoreVersionExperiment?.data?.id;
        if (experimentId) {
            const experiment = await client.get<any>(`/appStoreVersionExperiments/${enc(experimentId)}`, { include: 'appStoreVersion' });
            const versionId = experiment.data?.relationships?.appStoreVersion?.data?.id;
            if (!versionId) throw new CliUsage('实验没有 appStoreVersion 关系');
            const version = await client.get<any>(`/appStoreVersions/${enc(versionId)}`, { include: 'app' });
            const appId = version.data?.relationships?.app?.data?.id;
            if (!appId) throw new CliUsage('实验版本没有 app 关系');
            return appId;
        }
        const experimentV2Id = treatment.data?.relationships?.appStoreVersionExperimentV2?.data?.id;
        if (!experimentV2Id) throw new CliUsage('treatment 没有实验关系');
        return findAppContaining(client, 'appStoreVersionExperimentsV2', experimentV2Id);
    }
    const loc = await client.get<any>(`/appCustomProductPageLocalizations/${enc(t.id)}`, { include: 'appCustomProductPageVersion' });
    const versionId = loc.data?.relationships?.appCustomProductPageVersion?.data?.id;
    if (!versionId) throw new CliUsage('CPP 本地化没有版本关系');
    const version = await client.get<any>(`/appCustomProductPageVersions/${enc(versionId)}`, { include: 'appCustomProductPage' });
    const cppId = version.data?.relationships?.appCustomProductPage?.data?.id;
    const cpp = await client.get<any>(`/appCustomProductPages/${enc(cppId)}`, { include: 'app' });
    const appId = cpp.data?.relationships?.app?.data?.id;
    if (!appId) throw new CliUsage('CPP 没有 app 关系');
    return appId;
}

async function findAppContaining(client: AppStoreConnectClient, collection: 'appEvents' | 'appStoreVersionExperimentsV2', resourceId: string): Promise<string> {
    const apps = await client.getAllPages<any>('/apps');
    const matches: string[] = [];
    for (const app of apps) {
        const items = await client.getAllPages<any>(`/apps/${enc(app.id)}/${collection}`);
        if (items.some((item) => item.id === resourceId)) matches.push(app.id);
    }
    if (matches.length !== 1) throw new CliUsage(`无法唯一确认 ${resourceId} 所属 app`);
    return matches[0]!;
}

async function createAssetPlacement(ctx: Ctx, args: Record<string, any>) {
    const body = placementBody(args.imageId, args, args.placementType, args.placementGroup);
    if (!ctx.execute) {
        ctx.steps.push({ method: 'GET', path: '/appAssetLibraryRefData', body: null });
        ctx.steps.push({ method: 'GET', path: `/appAssetLibraryImages/${enc(args.imageId)}`, body: null });
        ctx.steps.push({ method: 'POST', path: '/appAssetLibraryPlacements', body });
        return;
    }
    const appId = await appForTarget(ctx.client!, args);
    const libraryId = await libraryIdForApp(ctx.client!, appId);
    const owned = await ctx.client!.get<any>(`/appAssetLibraries/${enc(libraryId)}/images`, { 'filter[id]': args.imageId, limit: 1 });
    if (!owned.data?.some((item: any) => item.id === args.imageId)) throw new CliUsage(`图片 ${args.imageId} 不属于目标 app ${appId}`);
    const image = await ctx.client!.get<any>(`/appAssetLibraryImages/${enc(args.imageId)}`);
    const reference = await getReference(ctx.client!);
    const specId = image.data?.attributes?.specId;
    if (!specId) throw new CliUsage(`图片 ${args.imageId} 尚未处理完成，没有 specId；请先查询状态`);
    try { validateGroup(reference, args.placementType, args.placementGroup, specId); }
    catch (error) { throw new CliUsage(error instanceof Error ? error.message : String(error)); }
    if (!(reference.placementTypes ?? []).find((t: any) => t.placementTypeId === args.placementType)?.acceptsAssetCategories?.includes(image.data?.attributes?.category)) {
        throw new CliUsage(`图片 category ${image.data?.attributes?.category} 不适用于 ${args.placementType}`);
    }
    const result = await write(ctx, 'POST', '/appAssetLibraryPlacements', body);
    return result?.data ?? result;
}

async function orderAssetPlacements(ctx: Ctx, args: Record<string, any>) {
    const body = orderBody(args.placementIds, args, args.placementGroup);
    if (!ctx.execute) {
        ctx.steps.push({ method: 'GET', path: '/appAssetLibraryRefData', body: null });
        ctx.steps.push({ method: 'POST', path: '/appAssetLibraryPlacementOrderingRequests', body });
        return;
    }
    const reference = await getReference(ctx.client!);
    if (!(reference.placementProfileGroups ?? []).some((g: any) => g.placementProfileGroupId === args.placementGroup)) {
        throw new CliUsage(`无效 placementGroup: ${args.placementGroup}；合法值: ${(reference.placementProfileGroups ?? []).map((g: any) => g.placementProfileGroupId).join(', ')}`);
    }
    const target = targetOf(args);
    for (const placementId of args.placementIds) {
        const item = await ctx.client!.get<any>(`/appAssetLibraryPlacements/${enc(placementId)}`, { include: target.key });
        if (item.data?.relationships?.[target.key]?.data?.id !== target.id || item.data?.attributes?.placementGroup !== args.placementGroup) {
            throw new CliUsage(`placement ${placementId} 不属于目标本地化和 group`);
        }
    }
    const result = await write(ctx, 'POST', '/appAssetLibraryPlacementOrderingRequests', body);
    return result?.data ?? result;
}

async function deleteLibraryImage(ctx: Ctx, imageId: string) {
    const path = `/appAssetLibraryImages/${enc(imageId)}/placements`;
    if (!ctx.execute) {
        ctx.steps.push({ method: 'GET', path, body: null, note: '必须为空才能删除图片' });
        ctx.steps.push({ method: 'DELETE', path: `/appAssetLibraryImages/${enc(imageId)}`, body: null });
        return;
    }
    const placements = await ctx.client!.getAllPages<any>(path, {}, { limit: 1 });
    if (placements.length) throw new CliUsage(`图片 ${imageId} 仍有 placement；先用 placement delete 删除，再删图片`);
    await write(ctx, 'DELETE', `/appAssetLibraryImages/${enc(imageId)}`, null);
    return { success: true, imageId };
}

const CREATIVE_TYPES: Record<string, string> = {
    header: 'PRODUCT_PAGE_HEADER_ASSET', search: 'APP_STORE_SEARCH_RESULTS_ASSET',
    'event-card': 'EVENT_CARD_ASSET', 'event-details': 'EVENT_DETAILS_PAGE_ASSET',
};
const CREATIVE_GROUP = 'DEFAULT_PROFILE';

function creativeTarget(args: Record<string, any>) {
    const target = targetOf(args);
    const placementType = CREATIVE_TYPES[args.type];
    if (!placementType) throw new CliUsage(`无效创意素材 type: ${args.type}`);
    if ((args.type.startsWith('event-')) !== (target.key === 'appEventLocalization')) {
        throw new CliUsage(`${args.type} 与目标本地化类型不匹配`);
    }
    return { target, placementType, path: `/${target.type}/${enc(target.id)}/placements` };
}

function creativeOwnershipSteps(ctx: Ctx, target: ReturnType<typeof targetOf>) {
    const add = (path: string, include?: string, note?: string) =>
        ctx.steps.push({ method: 'GET', path, body: null, ...(include ? { params: { include } } : {}), ...(note ? { note } : {}) });
    add(`/${target.type}/${enc(target.id)}`,
        target.key === 'appStoreVersionLocalization' ? 'appStoreVersion'
            : target.key === 'appCustomProductPageLocalization' ? 'appCustomProductPageVersion'
                : target.key === 'appEventLocalization' ? 'appEvent' : 'appStoreVersionExperimentTreatment');
    if (target.key === 'appStoreVersionLocalization') add('/appStoreVersions/{appStoreVersionId}', 'app');
    if (target.key === 'appCustomProductPageLocalization') {
        add('/appCustomProductPageVersions/{cppVersionId}', 'appCustomProductPage');
        add('/appCustomProductPages/{cppId}', 'app');
    }
    if (target.key === 'appEventLocalization') {
        add('/apps', undefined, '分页列出 app，确认活动归属');
        add('/apps/{appId}/appEvents', undefined, '对每个 app 分页查找目标 appEventId，必须唯一');
    }
    if (target.key === 'appStoreVersionExperimentTreatmentLocalization') {
        add('/appStoreVersionExperimentTreatments/{treatmentId}', 'appStoreVersionExperiment,appStoreVersionExperimentV2');
        add('/appStoreVersionExperiments/{experimentId}', 'appStoreVersion', '旧版实验关系');
        add('/appStoreVersions/{appStoreVersionId}', 'app', '旧版实验关系');
        add('/apps', undefined, 'V2 实验：分页列出 app');
        add('/apps/{appId}/appStoreVersionExperimentsV2', undefined, 'V2 实验：逐 app 分页确认归属');
    }
}

async function existingCreative(client: AppStoreConnectClient, path: string, placementType: string) {
    const items = await client.getAllPages<any>(path, { 'filter[placementType]': placementType, 'filter[placementGroup]': CREATIVE_GROUP, include: 'image' });
    if (items.length > 1) throw new CliUsage(`${placementType} 返回多个 placement，拒绝自动修改`);
    return items[0];
}

async function ensureImageOnlyOnPlacement(client: AppStoreConnectClient, imageId: string, placementId: string) {
    const placements = await client.getAllPages<{ id: string }>(`/appAssetLibraryImages/${enc(imageId)}/placements`);
    if (placements.some((item) => item.id !== placementId)) {
        throw new CliUsage(`图片 ${imageId} 还用于其他 placement；不能删除图片`);
    }
}

async function rollbackCreativeImage(client: AppStoreConnectClient, imageId: string, cause: unknown): Promise<never> {
    const message = cause instanceof Error ? cause.message : String(cause);
    try {
        await client.delete(`/appAssetLibraryImages/${enc(imageId)}`);
        throw new CliUsage(`${message}；刚上传的图片 ${imageId} 已回滚`);
    } catch (rollbackError) {
        if (rollbackError instanceof CliUsage) throw rollbackError;
        throw new Error(`${message}；回滚图片 ${imageId} 失败：${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
    }
}

async function setCreativeAsset(ctx: Ctx, args: Record<string, any>) {
    const { target, placementType, path } = creativeTarget(args);
    if (args.deleteOldImage && !args.replaceExisting) throw new CliUsage('--delete-old-image 需要同时指定 --replace-existing');
    const body = placementBody('{reservedId}', args, placementType, CREATIVE_GROUP);
    if (!ctx.execute) {
        creativeOwnershipSteps(ctx, target);
        ctx.steps.push({ method: 'GET', path: '/apps/{appId}/assetLibrary', body: null });
        ctx.steps.push({ method: 'GET', path: '/appAssetLibraryRefData', body: null });
        ctx.steps.push({ method: 'GET', path, params: { 'filter[placementType]': placementType, 'filter[placementGroup]': CREATIVE_GROUP, include: 'image' }, body: null,
            note: args.replaceExisting ? '确认旧 placement，准备替换' : '若已有 placement，立即报错且不上传' });
        if (args.deleteOldImage) ctx.steps.push({ method: 'GET', path: '/appAssetLibraryImages/{oldImageId}/placements', body: null,
            note: '预检旧图只用于当前 placement；有其他引用则在上传前拒绝' });
        ctx.steps.push({ method: 'POST', path: '/appAssetLibraryImages', body: reserveImageBody('{assetLibraryId}', args.file, 'CREATIVE_ASSETS') });
        ctx.steps.push(plannedUploadStep());
        ctx.steps.push({ method: 'PATCH', path: '/appAssetLibraryImages/{reservedId}', body: commitImageBody('{reservedId}') });
        ctx.steps.push({ method: 'GET', path: '/appAssetLibraryImages/{reservedId}', body: null, note: '轮询至得到 specId；用 reference 校验规格' });
        ctx.steps.push({ method: 'DELETE', path: '/appAssetLibraryImages/{reservedId}', body: null, note: '仅规格不合格或新 placement 创建失败时回滚' });
        if (args.replaceExisting) ctx.steps.push({ method: 'DELETE', path: '/appAssetLibraryPlacements/{existingId}', body: null, note: '有旧位置时先删旧 placement' });
        ctx.steps.push({ method: 'POST', path: '/appAssetLibraryPlacements', body });
        if (args.deleteOldImage) {
            ctx.steps.push({ method: 'GET', path: '/appAssetLibraryImages/{oldImageId}/placements', body: null, note: '必须无其他 placement' });
            ctx.steps.push({ method: 'DELETE', path: '/appAssetLibraryImages/{oldImageId}', body: null, note: '新 placement 建成后删除旧图' });
        }
        return;
    }
    const appId = await appForTarget(ctx.client!, args);
    const libraryId = await libraryIdForApp(ctx.client!, appId);
    const reference = await getReference(ctx.client!);
    try { validateGroup(reference, placementType, CREATIVE_GROUP); }
    catch (error) { throw new CliUsage(error instanceof Error ? error.message : String(error)); }
    const accepted = (reference.placementTypes ?? []).find((item: any) => item.placementTypeId === placementType)?.acceptsAssetCategories;
    if (!accepted?.includes('CREATIVE_ASSETS')) throw new CliUsage(`${placementType} 不接受 CREATIVE_ASSETS category`);
    const previous = await existingCreative(ctx.client!, path, placementType);
    if (previous && !args.replaceExisting) throw new CliUsage(`该位置已有 placement ${previous.id}；使用 --replace-existing true 替换`);
    const oldImageId = previous?.relationships?.image?.data?.id;
    if (args.deleteOldImage && previous && !oldImageId) throw new CliUsage(`placement ${previous.id} 没有 image 关系，不能删除旧图`);
    if (args.deleteOldImage && oldImageId) await ensureImageOnlyOnPlacement(ctx.client!, oldImageId, previous.id);
    const image = await uploadImage(ctx.client!, libraryId, args.file, 'CREATIVE_ASSETS');
    try { validateGroup(reference, placementType, CREATIVE_GROUP, image.specId); }
    catch (error) { return rollbackCreativeImage(ctx.client!, image.id, error); }
    if (previous) await ctx.client!.delete(`/appAssetLibraryPlacements/${enc(previous.id)}`)
        .catch((error) => rollbackCreativeImage(ctx.client!, image.id, error));
    let placement: any;
    try { placement = await ctx.client!.post<any>('/appAssetLibraryPlacements', placementBody(image.id, args, placementType, CREATIVE_GROUP)); }
    catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return rollbackCreativeImage(ctx.client!, image.id,
            previous ? new Error(`旧 placement ${previous.id} 已删除；新建失败：${detail}`) : error);
    }
    if (args.deleteOldImage && oldImageId && oldImageId !== image.id) {
        try { await deleteLibraryImage(ctx, oldImageId); }
        catch (error) {
            throw new Error(`新 placement ${placement.data?.id} 已建成；旧图片 ${oldImageId} 删除失败：${error instanceof Error ? error.message : String(error)}`);
        }
    }
    return { imageId: image.id, placementId: placement.data?.id, ...(previous ? { replacedPlacementId: previous.id } : {}),
        ...(args.deleteOldImage && oldImageId ? { deletedImageId: oldImageId } : {}) };
}

async function removeCreativeAsset(ctx: Ctx, args: Record<string, any>) {
    const { target, placementType, path } = creativeTarget(args);
    if (!ctx.execute) {
        creativeOwnershipSteps(ctx, target);
        ctx.steps.push({ method: 'GET', path, params: { 'filter[placementType]': placementType, 'filter[placementGroup]': CREATIVE_GROUP, include: 'image' }, body: null });
        if (args.deleteImage) ctx.steps.push({ method: 'GET', path: '/appAssetLibraryImages/{imageId}/placements', body: null,
            note: '预检图片只用于当前 placement；有其他引用则不删除 placement' });
        ctx.steps.push({ method: 'DELETE', path: '/appAssetLibraryPlacements/{existingId}', body: null, note: '先删 placement，避免 CPP 删除后 INACTIVE 无法删除' });
        if (args.deleteImage) {
            ctx.steps.push({ method: 'GET', path: '/appAssetLibraryImages/{imageId}/placements', body: null, note: '必须无其他 placement' });
            ctx.steps.push({ method: 'DELETE', path: '/appAssetLibraryImages/{imageId}', body: null });
        }
        return;
    }
    await appForTarget(ctx.client!, args);
    const previous = await existingCreative(ctx.client!, path, placementType);
    if (!previous) throw new CliUsage(`该位置没有 ${placementType} placement`);
    const imageId = previous.relationships?.image?.data?.id;
    if (args.deleteImage && !imageId) throw new CliUsage(`placement ${previous.id} 没有 image 关系，不能删除图片`);
    if (args.deleteImage && imageId) await ensureImageOnlyOnPlacement(ctx.client!, imageId, previous.id);
    await ctx.client!.delete(`/appAssetLibraryPlacements/${enc(previous.id)}`);
    if (args.deleteImage && imageId) {
        try { await deleteLibraryImage(ctx, imageId); }
        catch (error) {
            throw new Error(`placement ${previous.id} 已删除；图片 ${imageId} 删除失败：${error instanceof Error ? error.message : String(error)}`);
        }
    }
    return { placementId: previous.id, ...(args.deleteImage && imageId ? { deletedImageId: imageId } : {}) };
}

async function uploadLibraryScreenshots(ctx: Ctx, args: Record<string, any>) {
    if (args.screenshotDisplayType) throw new CliUsage('旧 display type 只支持 --legacy；请使用 asset-library reference 选择 --placement-group');
    if (!args.placementGroup) throw new CliUsage('新截图流程需要 --placement-group；用 asset-library reference 查看合法值');
    const target = { appStoreVersionLocalizationId: args.appStoreVersionLocalizationId,
        appCustomProductPageLocalizationId: args.appCustomProductPageLocalizationId };
    const t = targetOf(target);
    const path = `/${t.type}/${enc(t.id)}/placements`;
    const concurrency = clampInt(args.concurrency, DEFAULT_UPLOAD_CONCURRENCY, 1, 8, '--concurrency');
    const timeoutMs = clampInt(args.waitTimeoutSeconds, DEFAULT_IMAGE_WAIT_MS / 1000, 10, 3600, '--wait-timeout-seconds') * 1000;
    const listParams = { 'filter[placementType]': 'APP_SCREENSHOT', 'filter[placementGroup]': args.placementGroup, sort: 'placementGroupPosition', include: 'image' };
    if (!ctx.execute) {
        ctx.steps.push({ method: 'GET', path: `/${t.type}/${enc(t.id)}`, body: null, params: { include: t.key === 'appStoreVersionLocalization' ? 'appStoreVersion' : 'appCustomProductPageVersion' } });
        if (t.key === 'appStoreVersionLocalization') ctx.steps.push({ method: 'GET', path: '/appStoreVersions/{appStoreVersionId}', body: null, params: { include: 'app' } });
        else {
            ctx.steps.push({ method: 'GET', path: '/appCustomProductPageVersions/{appCustomProductPageVersionId}', body: null, params: { include: 'appCustomProductPage' } });
            ctx.steps.push({ method: 'GET', path: '/appCustomProductPages/{appCustomProductPageId}', body: null, params: { include: 'app' } });
        }
        ctx.steps.push({ method: 'GET', path: '/apps/{appId}/assetLibrary', body: null });
        ctx.steps.push({ method: 'GET', path: '/appAssetLibraryRefData', body: null });
        ctx.steps.push({ method: 'GET', path, body: null, params: listParams });
        // 实际顺序：先全部上传并等处理完（并发 concurrency），再删旧 placement、挂新 placement、排序
        for (const file of args.imagePaths) {
            ctx.steps.push({ method: 'POST', path: '/appAssetLibraryImages', body: reserveImageBody('{assetLibraryId}', file), note: `并发上传，最多 ${concurrency} 张同时进行` });
            ctx.steps.push(plannedUploadStep());
            ctx.steps.push({ method: 'PATCH', path: '/appAssetLibraryImages/{reservedId}', body: commitImageBody('{reservedId}') });
            ctx.steps.push({ method: 'GET', path: '/appAssetLibraryImages/{reservedId}', body: null, note: `轮询直到处理完成，最多 ${timeoutMs / 1000} 秒` });
        }
        if (args.replaceExisting) ctx.steps.push({ method: 'DELETE', path: '/appAssetLibraryPlacements/{existingId}', body: null, note: '所有新图处理完后，删每个现有 placement' });
        for (let i = 0; i < args.imagePaths.length; i++) {
            ctx.steps.push({ method: 'POST', path: '/appAssetLibraryPlacements', body: placementBody('{reservedId}', target, 'APP_SCREENSHOT', args.placementGroup) });
        }
        ctx.steps.push({ method: 'POST', path: '/appAssetLibraryPlacementOrderingRequests', body: orderBody(['{existingOrCreatedPlacementIds}'], target, args.placementGroup) });
        return;
    }
    // --state 在任何网络请求前校验（格式、目录可写），避免上传完才发现写不了
    const statePath = typeof args.state === 'string' && args.state ? resolvePath(args.state) : undefined;
    const state = prepareUploadState(statePath);
    const files = (args.imagePaths as string[]).map((file) => resolvePath(file));
    const fingerprints = Object.fromEntries(files.map((file) => [file, fingerprint(file)]));

    const appId = await appForTarget(ctx.client!, target);
    if (args.appId && args.appId !== appId) throw new CliUsage(`--app-id ${args.appId} 与本地化所属 app ${appId} 不一致`);
    const libraryId = await libraryIdForApp(ctx.client!, appId);
    if (state.libraryId && state.libraryId !== libraryId) {
        throw new CliUsage(`--state 文件属于素材库 ${state.libraryId}，不是本 app 的 ${libraryId}；每个 app/语言用单独的 state 文件`);
    }
    state.libraryId = libraryId;
    // 只复用内容没变的图：文件改过就当新图重传
    const known: Record<string, string> = {};
    for (const file of files) {
        const entry = state.images[file];
        if (entry && entry.sha256 === fingerprints[file]) known[file] = entry.imageId;
    }
    const reference = await getReference(ctx.client!);
    try { validateGroup(reference, 'APP_SCREENSHOT', args.placementGroup); }
    catch (error) { throw new CliUsage(error instanceof Error ? error.message : String(error)); }
    const existing = await ctx.client!.getAllPages<any>(path, listParams);
    const existingIds = new Set<string>(existing.map((item) => item.id));
    const existingByImage = new Map<string, string>();
    for (const item of existing) {
        const imageId = item.relationships?.image?.data?.id;
        if (imageId) existingByImage.set(imageId, item.id);
    }
    const feature = t.key === 'appStoreVersionLocalization' ? 'APP_STORE_VERSIONS' : 'CUSTOM_PRODUCT_PAGES';
    let maxCount: number;
    try { maxCount = screenshotLimit(reference, feature, args.placementGroup); }
    catch (error) { throw new CliUsage(error instanceof Error ? error.message : String(error)); }
    // 续传时已挂在本组的图不再新建 placement，也不重复计数
    const alreadyPlaced = args.replaceExisting ? 0 : files.filter((file) => known[file] && existingByImage.has(known[file]!)).length;
    const targetCount = (args.replaceExisting ? 0 : existing.length) + files.length - alreadyPlaced;
    if (targetCount > maxCount) {
        throw new CliUsage(`该 group 最多 ${maxCount} 张截图；当前 ${existing.length} 张，本次 ${files.length} 张。可使用 --replace-existing true`);
    }
    saveUploadState(statePath, state);

    const started = Date.now();
    let uploaded: UploadedImage[];
    try {
        uploaded = await uploadImages(ctx.client!, libraryId, files, {
            concurrency, timeoutMs, known,
            onUploaded: (file, imageId) => { state.images[file] = { imageId, sha256: fingerprints[file]! }; saveUploadState(statePath, state); },
        });
    } catch (error) {
        if (!(error instanceof BatchUploadError)) throw error;
        // 有 --state：保留已传图片，重跑同一命令即可续传；没有 --state：删掉本次新建的图，不在素材库留孤图
        const cleanup = statePath ? { deleted: [], leftover: [] } : await deleteImagesQuietly(ctx.client!, error.imageIds);
        throw new Error(JSON.stringify({ message: error.message, placementsCreated: 0,
            ready: error.ok.map((o) => ({ file: o.file, imageId: o.image.id })),
            failed: error.failures,
            ...(statePath ? { resume: `已记录到 ${statePath}；重跑同一命令会复用已传图片` }
                : { deletedImageIds: cleanup.deleted, leftoverImageIds: cleanup.leftover,
                    hint: '加 --state <文件> 可在失败后续传，不必整组重传' }) }));
    }
    const uploadMs = Date.now() - started;
    const invalid = uploaded.filter((image) => {
        try { validateGroup(reference, 'APP_SCREENSHOT', args.placementGroup, image.specId); return false; }
        catch { return true; }
    });
    if (invalid.length) {
        // 规格不符的图没用：删掉并从 state 移除；没有 --state 时整批新图都删
        const drop = statePath ? invalid.map((image) => image.id) : uploaded.map((image) => image.id).filter((id) => !existingByImage.has(id));
        const cleanup = await deleteImagesQuietly(ctx.client!, drop);
        for (const [file, entry] of Object.entries(state.images)) if (cleanup.deleted.includes(entry.imageId)) delete state.images[file];
        saveUploadState(statePath, state);
        let detail = '';
        try { validateGroup(reference, 'APP_SCREENSHOT', args.placementGroup, invalid[0]!.specId); }
        catch (error) { detail = error instanceof Error ? error.message : String(error); }
        throw new CliUsage(`${detail}；共 ${invalid.length} 张规格不符，未改动任何 placement；已删除图片 ${cleanup.deleted.join(', ') || '无'}${cleanup.leftover.length ? `，未删掉 ${cleanup.leftover.join(', ')}` : ''}`);
    }
    // 所有新图都处理完才动现有 placement
    const uploadedIds = new Set(uploaded.map((image) => image.id));
    // 与本批无关的旧 placement 保持在前；本批的（续传复用的 + 新建的）严格按 --image-paths 顺序排在后面
    const otherExistingIds = args.replaceExisting ? []
        : existing.filter((item) => !uploadedIds.has(item.relationships?.image?.data?.id)).map((item) => item.id);
    const ids: string[] = [];
    const deletedPlacementIds: string[] = [];
    const createdPlacementIds: string[] = [];
    const placedByImage = new Map<string, string>();
    const toPlace = args.replaceExisting ? uploaded : uploaded.filter((image) => !existingByImage.has(image.id));
    // 回查认领时排除：调用前已有的 + 本批已建/已认领的
    const claimed = new Set<string>(args.replaceExisting ? [] : existingIds);
    try {
        if (args.replaceExisting) for (const item of existing) {
            await ctx.client!.delete(`/appAssetLibraryPlacements/${enc(item.id)}`);
            deletedPlacementIds.push(item.id);
        }
        await mapLimit(toPlace, concurrency, async (image) => {
            const id = await createPlacementOnce(ctx.client!, path, image.id, target, args.placementGroup, claimed);
            createdPlacementIds.push(id);
            placedByImage.set(image.id, id);
        });
        ids.push(...otherExistingIds);
        for (const image of uploaded) {
            const id = (args.replaceExisting ? undefined : existingByImage.get(image.id)) ?? placedByImage.get(image.id);
            if (id) ids.push(id);
        }
        await retryTransient(() => ctx.client!.post('/appAssetLibraryPlacementOrderingRequests', orderBody(ids, target, args.placementGroup)),
            (ms) => ctx.client!.pause(ms));
    } catch (error) {
        throw new Error(JSON.stringify({ message: `挂载 placement 失败: ${error instanceof Error ? error.message : String(error)}`,
            deletedPlacementIds, createdPlacementIds, imageIds: uploaded.map((image) => image.id),
            hint: statePath
                ? `图片已记录在 ${statePath}，重跑同一命令会复用已传图片${args.replaceExisting ? '并重新整组替换' : '，已挂上的不会重复挂'}`
                : '图片未记录续传信息；用 placement list 核对后处理，下次批量上传建议加 --state' }));
    }
    return { success: true, appId, uploaded: uploaded.map((image) => ({ id: image.id, state: image.state, specId: image.specId })),
        createdPlacementIds, orderedPlacementIds: ids, placementGroup: args.placementGroup,
        ...(deletedPlacementIds.length ? { deletedPlacementIds } : {}),
        ...(uploaded.length !== toPlace.length ? { reusedPlacementIds: uploaded.filter((image) => existingByImage.has(image.id)).map((image) => existingByImage.get(image.id)) } : {}),
        timings: { uploadAndProcessMs: uploadMs, totalMs: Date.now() - started, concurrency } };
}

function clampInt(value: unknown, fallback: number, min: number, max: number, flag: string): number {
    if (value === undefined) return fallback;
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isInteger(n) || n < min || n > max) throw new CliUsage(`${flag} 取值应为 ${min}–${max} 的整数，收到 ${String(value)}`);
    return n;
}

type UploadState = { version: 2; libraryId?: string; images: Record<string, { imageId: string; sha256: string }> };

function fingerprint(file: string): string {
    return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** 读取并校验 --state，确认将来写得进去；不在这里创建或改写任何文件（预检无副作用）。 */
function prepareUploadState(statePath: string | undefined): UploadState {
    const empty: UploadState = { version: 2, images: {} };
    if (!statePath) return empty;
    let state = empty;
    if (existsSync(statePath)) {
        try {
            const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
            const images = parsed?.images;
            if (parsed?.version !== 2 || !images || typeof images !== 'object' || Array.isArray(images)
                || Object.values(images).some((v: any) => !v || typeof v.imageId !== 'string' || typeof v.sha256 !== 'string')) {
                throw new Error('格式不对（需要 version 2 与 images: {文件: {imageId, sha256}}）');
            }
            state = parsed as UploadState;
        } catch (error) {
            throw new CliUsage(`--state 文件 ${statePath} 无法使用: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    try {
        if (existsSync(statePath)) {
            if (!statSync(statePath).isFile()) throw new Error('不是普通文件');
            accessSync(statePath, constants.W_OK);
        }
        let dir = dirname(statePath);
        while (!existsSync(dir)) dir = dirname(dir); // 目录还不存在：检查最近的已存在上级能否建子目录
        if (!statSync(dir).isDirectory()) throw new Error(`${dir} 不是目录`);
        accessSync(dir, constants.W_OK | constants.X_OK);
    } catch (error) {
        throw new CliUsage(`--state 文件 ${statePath} 不可写: ${error instanceof Error ? error.message : String(error)}`);
    }
    return state;
}

function saveUploadState(statePath: string | undefined, state: UploadState) {
    if (!statePath) return;
    mkdirSync(dirname(statePath), { recursive: true });
    // 临时文件名带 pid 和随机串：多个进程误用同一文件时不会互删临时文件（仍建议一个语言一个文件）
    const tmp = `${statePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 1));
    renameSync(tmp, statePath);
}

async function deleteImagesQuietly(client: AppStoreConnectClient, imageIds: string[]) {
    const deleted: string[] = [];
    const leftover: string[] = [];
    for (const id of imageIds) {
        try { await client.delete(`/appAssetLibraryImages/${enc(id)}`); deleted.push(id); }
        catch { leftover.push(id); }
    }
    return { deleted, leftover };
}

/**
 * POST placement 不是幂等的：遇可重试错误（可能是响应丢失）先按 filter[image] 查这张图是否已挂上
 * （排除调用前就存在的 placement），没挂上才再发；最后一次失败前也查一次。
 */
async function createPlacementOnce(client: AppStoreConnectClient, path: string, imageId: string, target: Record<string, any>,
    group: string, claimed: Set<string>): Promise<string> {
    const sleep = (ms: number) => client.pause(ms);
    const lookup = async () => {
        const found = await retryTransient(() => client.getAllPages<any>(path,
            { 'filter[placementType]': 'APP_SCREENSHOT', 'filter[placementGroup]': group, 'filter[image]': imageId, include: 'image' }), sleep, 3, isNetworkError);
        // 只认图片确实是这张、且没被别人认领的 placement
        return found.find((item) => item?.id && !claimed.has(item.id) && item.relationships?.image?.data?.id === imageId)?.id as string | undefined;
    };
    for (let attempt = 0; ; attempt++) {
        try {
            const created = await client.post<any>('/appAssetLibraryPlacements', placementBody(imageId, target, 'APP_SCREENSHOT', group));
            claimed.add(created.data.id);
            return created.data.id;
        } catch (error) {
            if (!isTransientError(error)) throw error;
            await sleep(2000 * 2 ** attempt);
            const found = await lookup();
            if (found) { claimed.add(found); return found; }
            if (attempt >= 2) throw error;
        }
    }
}

async function uploadScreenshots(ctx: Ctx, args: Record<string, any>) {
    if (!args.screenshotDisplayType) throw new CliUsage('--legacy 需要 --screenshot-display-type');
    const imagePaths = (args.imagePaths ?? []) as string[];
    try {
        assertReadableFiles(imagePaths);
    } catch (error) {
        throw new CliUsage(error instanceof Error ? error.message : String(error));
    }
    const replace = args.replaceExisting !== false;
    if (replace) {
        const existing = await read(
            ctx,
            `/appStoreVersionLocalizations/${enc(args.appStoreVersionLocalizationId)}/appScreenshotSets`,
            { 'filter[screenshotDisplayType]': args.screenshotDisplayType, include: 'appScreenshots' }
        );
        for (const set of existing?.data || []) {
            const ids: string[] = (set.relationships?.appScreenshots?.data || []).map((shot: { id: string }) => shot.id);
            for (const shotId of ids) await write(ctx, 'DELETE', `/appScreenshots/${enc(shotId)}`, null);
            await write(ctx, 'DELETE', `/appScreenshotSets/${enc(set.id)}`, null);
        }
    }
    const createBodyJson = screenshotSetBody(args.appStoreVersionLocalizationId, args.screenshotDisplayType);
    const created = await write(ctx, 'POST', '/appScreenshotSets', createBodyJson);
    const setId = (created?.data?.id as string | undefined) ?? '{createdSetId}';
    const screenshotIds: string[] = [];
    for (const imagePath of imagePaths) {
        if (ctx.execute && ctx.client) {
            const realId = await uploadScreenshot(ctx.client, setId, imagePath);
            ctx.steps.push({ method: 'POST', path: '/appScreenshots', body: reserveScreenshotBody(setId, imagePath) });
            ctx.steps.push(plannedUploadStep());
            ctx.steps.push({ method: 'PATCH', path: `/appScreenshots/${realId}`, body: commitScreenshotBody(realId, imagePath) });
            screenshotIds.push(realId);
        } else {
            ctx.steps.push({ method: 'POST', path: '/appScreenshots', body: reserveScreenshotBody(setId, imagePath) });
            ctx.steps.push(plannedUploadStep());
            ctx.steps.push({ method: 'PATCH', path: '/appScreenshots/{reservedId}', body: commitScreenshotBody('{reservedId}', imagePath) });
            screenshotIds.push('{reservedId}');
        }
    }
    return { success: true, setId, screenshotDisplayType: args.screenshotDisplayType, screenshotIds };
}

export function assertWriteInputs(name: string, args: Record<string, unknown>): void {
    if (name === 'appstore_upload_screenshots' || name === 'appstore_upload_asset_library_image' || name === 'appstore_set_creative_asset') {
        const paths = name === 'appstore_upload_asset_library_image'
            ? [args.file].filter((item): item is string => typeof item === 'string')
            : name === 'appstore_set_creative_asset' ? [args.file].filter((item): item is string => typeof item === 'string')
            : Array.isArray(args.imagePaths) ? args.imagePaths.filter((item): item is string => typeof item === 'string') : [];
        try {
            assertReadableFiles(paths);
        } catch (error) {
            throw new CliUsage(error instanceof Error ? error.message : String(error));
        }
    }
    if (name === 'appstore_create_cpp') {
        const files = [args.cppImagePath, ...(Array.isArray(args.templateShotPaths) ? args.templateShotPaths : [])].filter(
            (file): file is string => typeof file === 'string'
        );
        try {
            assertReadableFiles(files);
        } catch (error) {
            throw new CliUsage(error instanceof Error ? error.message : String(error));
        }
    }
}

async function createCpp(ctx: Ctx, args: Record<string, any>) {
    const files = [args.cppImagePath, ...(Array.isArray(args.templateShotPaths) ? args.templateShotPaths : [])].filter(
        (file): file is string => typeof file === 'string'
    );
    try {
        assertReadableFiles(files);
    } catch (error) {
        throw new CliUsage(error instanceof Error ? error.message : String(error));
    }
    if (typeof args.promotionalText === 'string' && args.promotionalText.length > 170) {
        throw new CliUsage(`promotionalText exceeds 170 chars (${args.promotionalText.length})`);
    }
    const body = buildCppCreateBody(args.appId, args.name, args.promotionalText, args.locale ?? '{appPrimaryLocale}');
    if (!ctx.execute) {
        if (!args.legacy) {
            const group = args.placementGroup ?? 'IPHONE_FACE_ID_LARGE_PROFILE';
            const target = { appCustomProductPageLocalizationId: '{localeId}' };
            ctx.steps.push({ method: 'GET', path: '/appAssetLibraryRefData', body: null, note: '建 CPP 前校验 group 与截图数量上限' });
            ctx.steps.push({ method: 'GET', path: `/apps/${enc(args.appId)}/assetLibrary`, body: null });
            ctx.steps.push({ method: 'POST', path: '/appCustomProductPages', body });
            for (const file of files) {
                ctx.steps.push({ method: 'POST', path: '/appAssetLibraryImages', body: reserveImageBody('{assetLibraryId}', file) });
                ctx.steps.push(plannedUploadStep());
                ctx.steps.push({ method: 'PATCH', path: '/appAssetLibraryImages/{reservedId}', body: commitImageBody('{reservedId}') });
                ctx.steps.push({ method: 'GET', path: '/appAssetLibraryImages/{reservedId}', body: null, note: '轮询直到处理完成并校验 specId' });
                ctx.steps.push({ method: 'POST', path: '/appAssetLibraryPlacements', body: placementBody('{reservedId}', target, 'APP_SCREENSHOT', group) });
            }
            ctx.steps.push({ method: 'POST', path: '/appAssetLibraryPlacementOrderingRequests', body: orderBody(['{createdPlacementIds}'], target, group) });
            return;
        }
        ctx.steps.push({ method: 'POST', path: '/appCustomProductPages', body });
        const setBody = {
            data: {
                type: 'appScreenshotSets',
                attributes: { screenshotDisplayType: 'APP_IPHONE_65' },
                relationships: {
                    appCustomProductPageLocalization: {
                        data: { type: 'appCustomProductPageLocalizations', id: '{localeId}' },
                    },
                },
            },
        };
        ctx.steps.push({ method: 'POST', path: '/appScreenshotSets', body: setBody });
        for (const file of files) {
            ctx.steps.push({ method: 'POST', path: '/appScreenshots', body: reserveScreenshotBody('{screenshotSetId}', file) });
            ctx.steps.push(plannedUploadStep());
            ctx.steps.push({ method: 'PATCH', path: '/appScreenshots/{reservedId}', body: commitScreenshotBody('{reservedId}', file) });
        }
        return { dry_run: true };
    }
    if (!ctx.client) throw new CliUsage('没有可用的客户端');
    try {
        return await new CppManager(ctx.client, args.appId).createCpp(args.name, args.promotionalText, args.cppImagePath, args.templateShotPaths ?? [], args.placementGroup, args.legacy, args.locale);
    } catch (error) {
        if (error instanceof CppPreflightError) throw new CliUsage(error.message);
        throw error;
    }
}

async function upsertBetaLocalization(ctx: Ctx, args: Record<string, any>) {
    const attributes = pick(args, ['locale', 'description', 'feedbackEmail', 'marketingUrl', 'privacyPolicyUrl']);
    const listed = await read(ctx, `/apps/${enc(args.appId)}/betaAppLocalizations`);
    const existing = (listed?.data || []).find((item: { attributes?: { locale?: string }; id?: string }) => item.attributes?.locale === args.locale);
    if (existing?.id) {
        const body = patchBody('betaAppLocalizations', existing.id, attributes);
        const response = await write(ctx, 'PATCH', `/betaAppLocalizations/${enc(existing.id)}`, body);
        return response?.data ?? response;
    }
    const body = createBody('betaAppLocalizations', attributes, { key: 'app', type: 'apps', id: args.appId });
    const response = await write(ctx, 'POST', '/betaAppLocalizations', body);
    return response?.data ?? response;
}

async function runBatch(
    ctx: Ctx,
    updates: any[] | undefined,
    fn: (update: any) => Promise<unknown>,
    idOf: (update: any) => string
) {
    if (!Array.isArray(updates)) throw new CliUsage('updates 必须是数组');
    const results: { success: boolean; id: string; error?: string }[] = [];
    for (const update of updates) {
        try {
            await fn(update);
            results.push({ success: true, id: idOf(update) });
        } catch (error) {
            if (!ctx.execute) throw error;
            results.push({ success: false, id: idOf(update), error: error instanceof Error ? error.message : String(error) });
        }
    }
    const succeeded = results.filter((item) => item.success).length;
    const payload = { total: updates.length, succeeded, failed: updates.length - succeeded, results };
    if (ctx.execute && payload.failed > 0) throw new PartialBatch(payload);
    return payload;
}

export function writeNeedsRead(name: string, args: Record<string, unknown>): boolean {
    if (['appstore_submit_for_review', 'appstore_cancel_review', 'appstore_submit_event'].includes(name)) return true;
    if (name === 'appstore_upload_screenshots') return args.legacy === true && args.replaceExisting !== false;
    return new Set([
        'appstore_respond_to_review',
        'appstore_delete_review_response',
        'appstore_upsert_review_detail',
        'appstore_delete_screenshot_set',
        'appstore_upsert_beta_localization',
    ]).has(name);
}
