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

/** 网络层错误（无 HTTP 响应）、429、5xx 才值得重试。 */
export function isTransientError(error: unknown): boolean {
    const e = error as { response?: { status?: number }; status?: number; code?: string; message?: string } | undefined;
    const status = e?.response?.status ?? (typeof e?.status === 'number' && e.status > 0 ? e.status : undefined);
    if (status !== undefined) return status === 429 || status >= 500;
    if (e && typeof e === 'object' && 'status' in e && e.status === 0) return true;
    return /socket|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|timeout|network|closed unexpectedly/i
        .test(`${e?.code ?? ''} ${e?.message ?? String(error)}`);
}

/** 只用于幂等操作（S3 分片 PUT、commit PATCH、GET）：瞬时错误按 1s/2s/4s 退避最多重试 3 次。 */
export async function retryTransient<T>(fn: () => Promise<T>, sleep: (ms: number) => Promise<void>, retries = 3): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        try { return await fn(); }
        catch (error) {
            if (attempt >= retries || !isTransientError(error)) throw error;
            await sleep(1000 * 2 ** attempt);
        }
    }
}

/** 预留 → 上传字节 → commit，不等 Apple 处理。返回素材库图片 id。 */
export async function reserveAndUploadImage(client: AppStoreConnectClient, libraryId: string, file: string,
    category = 'APP_SCREENSHOTS_AND_PREVIEWS'): Promise<string> {
    const sleep = (ms: number) => client.pause(ms);
    const reserved = await client.post<any>('/appAssetLibraryImages', reserveImageBody(libraryId, file, category));
    const imageId: string = reserved.data.id;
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
    await retryTransient(() => client.patch(`/appAssetLibraryImages/${encodeURIComponent(imageId)}`, commitImageBody(imageId)), sleep);
    return imageId;
}

/** 轮询到 Apple 给出 specId 且离开 UPLOAD_COMPLETE/AWAITING_UPLOAD。间隔 2s 起、每次 ×1.5、封顶 10s。 */
export async function waitForImage(client: AppStoreConnectClient, imageId: string,
    opts: { timeoutMs?: number } = {}): Promise<UploadedImage> {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_IMAGE_WAIT_MS;
    const sleep = (ms: number) => client.pause(ms);
    let waited = 0;
    let delay = 2000;
    for (;;) {
        const current = await retryTransient(() => client.get<any>(`/appAssetLibraryImages/${encodeURIComponent(imageId)}`), sleep);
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

/** 按并发上限跑 fn，结果按输入顺序返回。 */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const index = next++;
            results[index] = await fn(items[index]!, index);
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
    return results;
}

/**
 * 一批图：上传受 concurrency 限制并发进行，每张传完立即开始等处理（等待不占上传名额）。
 * known 里已有的文件不再上传，直接等处理（续传）；已处理失败的续传图会重新上传一次。
 * 单张上传遇瞬时错误整张重来一次。全部成功按输入顺序返回；否则抛 BatchUploadError，已处理完的图不会被丢弃。
 */
export async function uploadImages(client: AppStoreConnectClient, libraryId: string, files: string[], opts: {
    concurrency?: number; timeoutMs?: number; category?: string;
    known?: Record<string, string>; onUploaded?: (file: string, imageId: string) => void;
} = {}): Promise<UploadedImage[]> {
    const limit = Math.max(1, opts.concurrency ?? DEFAULT_UPLOAD_CONCURRENCY);
    let active = 0;
    const queue: (() => void)[] = [];
    const slot = async <T>(fn: () => Promise<T>): Promise<T> => {
        if (active >= limit) await new Promise<void>((resolve) => queue.push(resolve));
        active++;
        try { return await fn(); }
        finally { active--; queue.shift()?.(); }
    };
    const created: string[] = [];
    const upload = async (file: string) => {
        const id = await slot(async () => {
            try { return await reserveAndUploadImage(client, libraryId, file, opts.category); }
            catch (error) {
                if (!isTransientError(error)) throw error;
                return reserveAndUploadImage(client, libraryId, file, opts.category);
            }
        });
        created.push(id);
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
                    if (!(error instanceof ImageProcessingFailed) && (error as { status?: number })?.status !== 404) throw error;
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
        throw new BatchUploadError(ok, failures, created);
    }
    return outcomes.map((o) => (o as { image: UploadedImage }).image);
}

export async function libraryIdForApp(client: AppStoreConnectClient, appId: string): Promise<string> {
    const response = await client.get<any>(`/apps/${encodeURIComponent(appId)}/assetLibrary`);
    if (!response.data?.id) throw new Error(`app ${appId} 未返回 assetLibrary`);
    return response.data.id;
}
