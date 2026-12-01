import axios from 'axios';
import { readFileSync, statSync } from 'fs';
import { basename } from 'path';
import type { AppStoreConnectClient } from '../api-client/client.js';

export type Target = { appStoreVersionLocalizationId?: string; appCustomProductPageLocalizationId?: string;
    appEventLocalizationId?: string; appStoreVersionExperimentTreatmentLocalizationId?: string };

export function targetOf(target: Target) {
    const selected = [
        { key: 'appStoreVersionLocalization', type: 'appStoreVersionLocalizations', id: target.appStoreVersionLocalizationId },
        { key: 'appCustomProductPageLocalization', type: 'appCustomProductPageLocalizations', id: target.appCustomProductPageLocalizationId },
        { key: 'appEventLocalization', type: 'appEventLocalizations', id: target.appEventLocalizationId },
        { key: 'appStoreVersionExperimentTreatmentLocalization', type: 'appStoreVersionExperimentTreatmentLocalizations', id: target.appStoreVersionExperimentTreatmentLocalizationId },
    ].filter((item) => !!item.id);
    if (selected.length !== 1) throw new Error('必须且只能指定一个本地化 ID');
    return selected[0] as { key: string; type: string; id: string };
}

export const relationship = (type: string, id: string) => ({ data: { type, id } });

export function reserveImageBody(libraryId: string, file: string, category = 'APP_SCREENSHOTS_AND_PREVIEWS') {
    return { data: { type: 'appAssetLibraryImages', attributes: {
        fileName: basename(file), fileSize: statSync(file).size, category,
    }, relationships: { assetLibrary: relationship('appAssetLibraries', libraryId) } } };
}

export function commitImageBody(imageId: string) {
    return { data: { type: 'appAssetLibraryImages', id: imageId, attributes: { uploaded: true } } };
}

export function placementBody(imageId: string, target: Target, placementType: string, placementGroup: string) {
    const t = targetOf(target);
    return { data: { type: 'appAssetLibraryPlacements', attributes: { placementType, placementGroup },
        relationships: { image: relationship('appAssetLibraryImages', imageId), [t.key]: relationship(t.type, t.id) } } };
}

export function orderBody(ids: string[], target: Target, placementGroup: string) {
    const t = targetOf(target);
    if (!ids.length || new Set(ids).size !== ids.length) throw new Error('placementIds 必须是非空且不重复的列表');
    return { data: { type: 'appAssetLibraryPlacementOrderingRequests', attributes: { placementGroup },
        relationships: { orderedPlacements: { data: ids.map((id) => ({ type: 'appAssetLibraryPlacements', id })) },
            [t.key]: relationship(t.type, t.id) } } };
}

export async function getReference(client: AppStoreConnectClient): Promise<any> {
    const response = await client.get<any>('/appAssetLibraryRefData');
    const datum = response.data?.[0];
    if (!datum?.attributes) throw new Error('Apple 未返回 App Asset Library reference data');
    return datum.attributes;
}

export function validateGroup(reference: any, placementType: string, placementGroup: string, specId?: string | null) {
    const allGroups: string[] = (reference.placementProfileGroups ?? []).map((g: any) => g.placementProfileGroupId);
    const type = (reference.placementTypes ?? []).find((t: any) => t.placementTypeId === placementType);
    if (!type) throw new Error(`未知 placementType: ${placementType}；合法值: ${(reference.placementTypes ?? []).map((t: any) => t.placementTypeId).join(', ')}`);
    const mapping = (type.specMappings ?? []).find((m: any) => m.placementGroupId === placementGroup);
    if (!allGroups.includes(placementGroup) || !mapping) {
        const allowed = (type.specMappings ?? []).map((m: any) => m.placementGroupId);
        throw new Error(`无效 placementGroup: ${placementGroup}；${placementType} 合法值: ${allowed.join(', ')}`);
    }
    if (specId && !mapping.specs?.includes(specId)) {
        const allowed = (mapping.specs ?? []).map((id: string) => {
            const spec = (reference.imageSpecs ?? []).find((item: any) => item.specId === id);
            return spec ? `${id} ${JSON.stringify(spec.dimensions ?? spec)}` : id;
        });
        throw new Error(`图片 specId ${specId} 不适用于 ${placementType}/${placementGroup}；允许: ${allowed.join(', ')}`);
    }
}

export function screenshotLimit(reference: any, featureId: string, placementGroup: string): number {
    const feature = (reference.features ?? []).find((item: any) => item.featureId === featureId);
    const policy = feature?.placementPolicies?.find((item: any) => item.placementType === 'APP_SCREENSHOT');
    const maxCount = policy?.groupLimits?.find((item: any) => item.groupIds?.includes(placementGroup))?.maxCount;
    if (!Number.isInteger(maxCount) || maxCount < 1) {
        throw new Error(`reference data 未提供 ${featureId}/${placementGroup} 的 APP_SCREENSHOT 上限`);
    }
    return maxCount;
}

export type UploadedImage = { id: string; state: string; specId: string; imageAsset?: unknown };

/** Apple 处理一张图通常 10–60 秒，高峰期会更久；默认最多等 10 分钟。 */
export const DEFAULT_IMAGE_WAIT_MS = 600_000;
export const DEFAULT_UPLOAD_CONCURRENCY = 4;
const S3_TIMEOUT_MS = 180_000;

export class ImageWaitTimeout extends Error {
    constructor(public readonly imageId: string, waitedMs: number) {
        super(`图片 ${imageId} 等待 Apple 处理 ${Math.round(waitedMs / 1000)} 秒仍未完成；可用 asset-library images 查询状态，或带同一个 --state 重跑续传`);
    }
}

export class ImageProcessingFailed extends Error {
    constructor(public readonly imageId: string, detail: string) {
        super(`图片 ${imageId} 处理失败: ${detail}`);
    }
}

export type BatchFailure = { file: string; imageId?: string; error: string; pending: boolean };

/** 一批图里有失败或仍在处理的：ok 是已处理完的，failures 逐张说明原因；imageIds 是本次已在素材库建出的全部图片 id。 */
export class BatchUploadError extends Error {
    constructor(
        public readonly ok: { file: string; image: UploadedImage }[],
        public readonly failures: BatchFailure[],
        public readonly imageIds: string[],
    ) {
        super(`${failures.length} 张图片未完成（${failures.filter((f) => f.pending).length} 张仍在处理）: `
            + failures.map((f) => `${f.file}: ${f.error}`).join('；'));
    }
}

const NETWORK_CODES = /^(ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ERR_NETWORK|ERR_SOCKET_CONNECTION_TIMEOUT|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT)$/;

function httpStatusOf(error: unknown): number | undefined {
    const e = error as { response?: { status?: number }; status?: number } | undefined;
    const status = e?.response?.status ?? e?.status;
    return typeof status === 'number' && status > 0 ? status : undefined;
}

/** 没有 HTTP 响应的网络层错误（连接断开、超时等）。本地文件错误（ENOENT 等）不算。 */
export function isNetworkError(error: unknown): boolean {
    if (httpStatusOf(error) !== undefined) return false;
    const e = error as { code?: string; message?: string; status?: number } | undefined;
    if (e?.code === 'RETRY_AFTER') return false;
    if (e?.status === 0) return true;
    if (e?.code) return NETWORK_CODES.test(e.code);
    return /socket|network error|closed unexpectedly|timeout of \d+ms exceeded/i.test(e?.message ?? String(error));
}

/** 网络层错误、429、5xx 才值得重试；Retry-After 超过 60 秒（RETRY_AFTER）和 4xx 业务错误不重试。 */
export function isTransientError(error: unknown): boolean {
    if ((error as { code?: string } | undefined)?.code === 'RETRY_AFTER') return false;
    const status = httpStatusOf(error);
    if (status !== undefined) return status === 429 || status >= 500;
    return isNetworkError(error);
}

/** 只用于幂等操作：可重试错误按 1s/2s/4s 退避最多重试 3 次。 */
export async function retryTransient<T>(fn: () => Promise<T>, sleep: (ms: number) => Promise<void>, retries = 3,
    retryable: (error: unknown) => boolean = isTransientError): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        try { return await fn(); }
        catch (error) {
            if (attempt >= retries || !retryable(error)) throw error;
            await sleep(1000 * 2 ** attempt);
        }
    }
}

/**
 * 预留 → 上传字节 → commit，不等 Apple 处理。返回素材库图片 id。
 * 预留成功后立即回调 onReserved；之后任一步失败会尝试删掉这张预留图，删掉了就在错误上标 discardedImageId。
 */
export async function reserveAndUploadImage(client: AppStoreConnectClient, libraryId: string, file: string,
    category = 'APP_SCREENSHOTS_AND_PREVIEWS', onReserved?: (imageId: string) => void): Promise<string> {
    const sleep = (ms: number) => client.pause(ms);
    const reserved = await client.post<any>('/appAssetLibraryImages', reserveImageBody(libraryId, file, category));
    const imageId: string = reserved.data.id;
    onReserved?.(imageId);
    try {
        const bytes = readFileSync(file);
        const ops: any[] = reserved.data.attributes?.uploadOperations ?? [];
        if (!ops.length) throw new Error(`图片 ${imageId} 未返回 uploadOperations`);
        for (const op of ops) {
            const offset = op.offset ?? 0;
            const length = op.length ?? bytes.length;
            await retryTransient(() => axios.request({ method: op.method ?? 'PUT', url: op.url, proxy: false, timeout: S3_TIMEOUT_MS,
                headers: Object.fromEntries((op.requestHeaders ?? []).map((h: any) => [h.name, h.value])),
                data: bytes.subarray(offset, offset + length) }), sleep);
        }
        await commitImage(client, imageId, sleep);
        return imageId;
    } catch (error) {
        try {
            await client.delete(`/appAssetLibraryImages/${encodeURIComponent(imageId)}`);
            if (error && typeof error === 'object') (error as { discardedImageId?: string }).discardedImageId = imageId;
        } catch { /* 删不掉：留给上层按 imageIds 汇报或回滚 */ }
        throw error;
    }
}

/** commit 可重试；若重试时 Apple 回 409（上一次其实已生效），GET 一次确认已离开 AWAITING_UPLOAD 就算成功。 */
async function commitImage(client: AppStoreConnectClient, imageId: string, sleep: (ms: number) => Promise<void>) {
    let sent = false;
    try {
        await retryTransient(() => { sent = true; return client.patch(`/appAssetLibraryImages/${encodeURIComponent(imageId)}`, commitImageBody(imageId)); }, sleep);
    } catch (error) {
        if (!sent || httpStatusOf(error) !== 409) throw error;
        const current = await client.get<any>(`/appAssetLibraryImages/${encodeURIComponent(imageId)}`);
        const state = current.data?.attributes?.state;
        if (!state || state === 'AWAITING_UPLOAD') throw error;
    }
}

/** 轮询到 Apple 给出 specId 且离开 UPLOAD_COMPLETE/AWAITING_UPLOAD。间隔 2s 起、每次 ×1.5、封顶 10s。 */
export async function waitForImage(client: AppStoreConnectClient, imageId: string,
    opts: { timeoutMs?: number } = {}): Promise<UploadedImage> {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_IMAGE_WAIT_MS;
    const sleep = (ms: number) => client.pause(ms);
    let waited = 0;
    let delay = 2000;
    for (;;) {
        // GET 的 429/5xx 已由 client 的 sendWithPolicy 重试；这里只补网络层错误，避免两层重试相乘
        const current = await retryTransient(() => client.get<any>(`/appAssetLibraryImages/${encodeURIComponent(imageId)}`), sleep, 3, isNetworkError);
        const attrs = current.data?.attributes ?? {};
        const state = attrs.state;
        if (state === 'FAILED' || state === 'REJECTED') throw new ImageProcessingFailed(imageId, JSON.stringify(attrs.stateDetails ?? state));
        if (attrs.specId && state !== 'UPLOAD_COMPLETE' && state !== 'AWAITING_UPLOAD') {
            return { id: imageId, state, specId: attrs.specId, imageAsset: attrs.imageAsset };
        }
        if (waited >= timeoutMs) throw new ImageWaitTimeout(imageId, waited);
        const step = Math.min(delay, timeoutMs - waited);
        await sleep(step);
        waited += step;
        delay = Math.min(10_000, Math.round(delay * 1.5));
    }
}

export async function uploadImage(client: AppStoreConnectClient, libraryId: string, file: string,
    category = 'APP_SCREENSHOTS_AND_PREVIEWS', opts: { timeoutMs?: number } = {}): Promise<UploadedImage> {
    const imageId = await reserveAndUploadImage(client, libraryId, file, category);
    return waitForImage(client, imageId, opts);
}

/**
 * 按并发上限跑 fn，结果按输入顺序返回。任一项失败后不再领取新项，等在途的跑完再抛第一个错误，
 * 所以抛错时调用方通过回调记录的"已完成"列表是完整的。
 */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    let failed = false;
    let firstError: unknown;
    const worker = async () => {
        while (!failed && next < items.length) {
            const index = next++;
            try { results[index] = await fn(items[index]!, index); }
            catch (error) {
                if (!failed) { failed = true; firstError = error; }
                return;
            }
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
    if (failed) throw firstError;
    return results;
}

/** 名额直接移交给排队者（不先释放再抢），并发数不会超过 limit。 */
export function semaphore(limit: number) {
    let active = 0;
    const queue: (() => void)[] = [];
    return async <T>(fn: () => Promise<T>): Promise<T> => {
        if (active >= limit) await new Promise<void>((resolve) => queue.push(resolve));
        else active++;
        try { return await fn(); }
        finally {
            const nextWaiter = queue.shift();
            if (nextWaiter) nextWaiter();
            else active--;
        }
    };
}

/**
 * 一批图：上传受 concurrency 限制并发进行，每张传完立即开始等处理（等待不占上传名额）。
 * known 里的文件不再上传，直接等处理（续传）；续传图已处理失败或已被删（404）时重新上传一次。
 * 单张上传遇可重试错误整张重来一次。全部成功按输入顺序返回；否则抛 BatchUploadError，
 * 其中 imageIds 是本次新建且仍留在素材库的全部图片 id（含未处理完的）。
 */
export async function uploadImages(client: AppStoreConnectClient, libraryId: string, files: string[], opts: {
    concurrency?: number; timeoutMs?: number; category?: string;
    known?: Record<string, string>; onUploaded?: (file: string, imageId: string) => void;
} = {}): Promise<UploadedImage[]> {
    const slot = semaphore(Math.max(1, opts.concurrency ?? DEFAULT_UPLOAD_CONCURRENCY));
    const created = new Set<string>();
    const reserveOnce = async (file: string) => {
        try { return await reserveAndUploadImage(client, libraryId, file, opts.category, (id) => created.add(id)); }
        catch (error) {
            const discarded = (error as { discardedImageId?: string })?.discardedImageId;
            if (discarded) created.delete(discarded);
            throw error;
        }
    };
    const upload = async (file: string) => {
        const id = await slot(async () => {
            try { return await reserveOnce(file); }
            catch (error) {
                if (!isTransientError(error)) throw error;
                return reserveOnce(file);
            }
        });
        opts.onUploaded?.(file, id);
        return id;
    };
    const outcomes = await Promise.all(files.map(async (file) => {
        let imageId = opts.known?.[file];
        try {
            if (imageId) {
                try { return { file, image: await waitForImage(client, imageId, opts) }; }
                catch (error) {
                    // 续传的图已处理失败或已被删掉（404）：重新上传；其他错误（含仍在处理）照常上报
                    if (!(error instanceof ImageProcessingFailed) && httpStatusOf(error) !== 404) throw error;
                    imageId = undefined;
                }
            }
            imageId = await upload(file);
            return { file, image: await waitForImage(client, imageId, opts) };
        } catch (error) {
            return { file, imageId, error: error instanceof Error ? error.message : String(error), pending: error instanceof ImageWaitTimeout };
        }
    }));
    const failures = outcomes.filter((o): o is BatchFailure & { file: string } => 'error' in o);
    if (failures.length) {
        const ok = outcomes.filter((o): o is { file: string; image: UploadedImage } => 'image' in o);
        throw new BatchUploadError(ok, failures, [...created]);
    }
    return outcomes.map((o) => (o as { image: UploadedImage }).image);
}

export async function libraryIdForApp(client: AppStoreConnectClient, appId: string): Promise<string> {
    const response = await client.get<any>(`/apps/${encodeURIComponent(appId)}/assetLibrary`);
    if (!response.data?.id) throw new Error(`app ${appId} 未返回 assetLibrary`);
    return response.data.id;
}
