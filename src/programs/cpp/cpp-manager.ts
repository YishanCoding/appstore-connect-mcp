import axios from 'axios';
import { createHash } from 'crypto';
import { accessSync, constants, readFileSync, statSync } from 'fs';
import { basename } from 'path';
import { AppStoreConnectClient } from '../api-client/index.js';
import { BatchUploadError, getReference, libraryIdForApp, orderBody, placementBody, screenshotLimit, uploadImages, validateGroup } from '../assets/library.js';
import {
    CppInfo,
    CppLocaleInfo,
    CreateCppResult,
    ListCppsResponse,
    ScreenshotReserveResponse,
    UploadOperation,
} from './types.js';

// Bypass system proxy for S3 and CDN calls — same fix as the Python upload script
const s3Client = axios.create({ proxy: false });

export class CppPreflightError extends Error {}

/**
 * Deleting a CPP turns its asset placements INACTIVE with no localization; Apple then answers
 * DELETE on them with 204 but keeps them, so their images can never be deleted. Remove the
 * placements while the CPP still exists.
 */
export async function detachCppPlacements(client: AppStoreConnectClient, cppId: string): Promise<string[]> {
    const removed: string[] = [];
    const versions = await client.getAllPages<any>(`/appCustomProductPages/${encodeURIComponent(cppId)}/appCustomProductPageVersions`);
    for (const version of versions) {
        const locs = await client.getAllPages<any>(`/appCustomProductPageVersions/${encodeURIComponent(version.id)}/appCustomProductPageLocalizations`);
        for (const loc of locs) {
            const placements = await client.getAllPages<any>(`/appCustomProductPageLocalizations/${encodeURIComponent(loc.id)}/placements`);
            for (const placement of placements) {
                await client.delete(`/appAssetLibraryPlacements/${encodeURIComponent(placement.id)}`);
                removed.push(placement.id);
            }
        }
    }
    return removed;
}

export function buildCppCreateBody(appId: string, name: string, promotionalText: string, locale = 'en-US') {
    return {
        data: {
            type: 'appCustomProductPages',
            attributes: { name },
            relationships: {
                app: { data: { type: 'apps', id: appId } },
                appCustomProductPageVersions: {
                    data: [{ type: 'appCustomProductPageVersions', id: '${v1}' }],
                },
            },
        },
        included: [
            {
                type: 'appCustomProductPageVersions',
                id: '${v1}',
                relationships: {
                    appCustomProductPageLocalizations: {
                        data: [{ type: 'appCustomProductPageLocalizations', id: '${loc1}' }],
                    },
                },
            },
            {
                type: 'appCustomProductPageLocalizations',
                id: '${loc1}',
                attributes: { locale, promotionalText },
            },
        ],
    };
}

function md5File(path: string): string {
    const data = readFileSync(path);
    return createHash('md5').update(data).digest('hex');
}

export class CppManager {
    constructor(
        private client: AppStoreConnectClient,
        private appId: string
    ) {}

    public async listCpps(options?: { all?: boolean; limit?: number }): Promise<CppInfo[]> {
        const path = `/apps/${this.appId}/appCustomProductPages`;
        const map = (d: ListCppsResponse['data'][number]): CppInfo => ({
            id: d.id,
            name: d.attributes.name,
            state: d.attributes.state,
            url: `https://apps.apple.com/us/app/id${this.appId}?ppid=${d.id}`,
        });
        if (options?.all) {
            const items = await this.client.getAllPages<ListCppsResponse['data'][number]>(path, {}, { limit: options.limit });
            return items.map(map);
        }
        const resp = await this.client.get<ListCppsResponse>(path, { limit: Math.min(options?.limit ?? 200, 200) });
        const data = options?.limit ? resp.data.slice(0, options.limit) : resp.data;
        return data.map(map);
    }

    public async deleteCpp(cppId: string): Promise<void> {
        await detachCppPlacements(this.client, cppId);
        await this.client.delete(`/appCustomProductPages/${cppId}`);
    }

    public async updateCppPromo(localeId: string, promotionalText: string): Promise<CppLocaleInfo> {
        const resp = await this.client.patch<{ data: { id: string; attributes: { locale: string; promotionalText: string } } }>(
            `/appCustomProductPageLocalizations/${localeId}`,
            {
                data: {
                    type: 'appCustomProductPageLocalizations',
                    id: localeId,
                    attributes: { promotionalText },
                },
            }
        );
        return {
            id: resp.data.id,
            locale: resp.data.attributes.locale,
            promotionalText: resp.data.attributes.promotionalText,
        };
    }

    public async createCpp(
        name: string,
        promotionalText: string,
        cppImagePath: string,
        templateShotPaths: string[],
        placementGroup = 'IPHONE_FACE_ID_LARGE_PROFILE',
        legacy = false,
        locale?: string
    ): Promise<CreateCppResult> {
        if (promotionalText.length > 170) {
            throw new Error(`promotionalText exceeds 170 chars (${promotionalText.length})`);
        }

        const allShots = [cppImagePath, ...templateShotPaths];
        for (const file of allShots) {
            try {
                const stat = statSync(file);
                if (!stat.isFile() || stat.size === 0) throw new Error('不是非空普通文件');
                accessSync(file, constants.R_OK);
            } catch {
                throw new CppPreflightError(`截图文件不存在、不可读、不是普通文件或为空: ${file}`);
            }
        }
        // Preflight the full batch before creating a CPP: a failed check must not leave one behind.
        let libraryId: string | undefined;
        let reference: any;
        if (!legacy) {
            reference = await getReference(this.client);
            try {
                validateGroup(reference, 'APP_SCREENSHOT', placementGroup);
                const maxCount = screenshotLimit(reference, 'CUSTOM_PRODUCT_PAGES', placementGroup);
                if (allShots.length > maxCount) throw new Error(`该 group 最多 ${maxCount} 张 CPP 截图；本次 ${allShots.length} 张`);
            } catch (error) {
                throw new CppPreflightError(error instanceof Error ? error.message : String(error));
            }
            libraryId = await libraryIdForApp(this.client, this.appId);
        }
        // The CPP locale must exist on the app's store version, so default to the app's primary locale.
        const cppLocale = locale ?? (await this.client.get<any>(`/apps/${encodeURIComponent(this.appId)}`)).data?.attributes?.primaryLocale ?? 'en-US';
        const createBody = buildCppCreateBody(this.appId, name, promotionalText, cppLocale);

        const createResp = await this.client.post<{ data: { id: string }; included: { type: string; id: string }[] }>(
            '/appCustomProductPages',
            createBody
        );

        const cppId = createResp.data.id;
        const localeId = createResp.included.find(
            (x) => x.type === 'appCustomProductPageLocalizations'
        )!.id;

        if (!legacy) {
            const target = { appCustomProductPageLocalizationId: localeId };
            const uploaded: { id: string; state: string; specId: string }[] = [];
            const createdPlacementIds: string[] = [];
            try {
                try {
                    for (const image of await uploadImages(this.client, libraryId!, allShots)) {
                        uploaded.push({ id: image.id, state: image.state, specId: image.specId });
                    }
                } catch (error) {
                    // 部分成功时也要把已建的图交给下面的回滚删除
                    if (error instanceof BatchUploadError) for (const id of error.imageIds) uploaded.push({ id, state: 'UNKNOWN', specId: '' });
                    throw error;
                }
                for (const image of uploaded) validateGroup(reference, 'APP_SCREENSHOT', placementGroup, image.specId);
                for (const image of uploaded) {
                    const placed = await this.client.post<{ data: { id: string } }>('/appAssetLibraryPlacements', placementBody(image.id, target, 'APP_SCREENSHOT', placementGroup));
                    createdPlacementIds.push(placed.data.id);
                }
                await this.client.post('/appAssetLibraryPlacementOrderingRequests', orderBody(createdPlacementIds, target, placementGroup));
            } catch (error) {
                // Roll back so a failed upload does not leave a half-built CPP behind.
                const leftovers: string[] = [];
                try {
                    await detachCppPlacements(this.client, cppId);
                    await this.client.delete(`/appCustomProductPages/${encodeURIComponent(cppId)}`);
                } catch {
                    leftovers.push(`CPP ${cppId}`);
                }
                for (const image of uploaded) {
                    try { await this.client.delete(`/appAssetLibraryImages/${encodeURIComponent(image.id)}`); }
                    catch { leftovers.push(`image ${image.id}`); }
                }
                const reason = error instanceof Error ? error.message : String(error);
                const note = leftovers.length ? `；回滚未清干净: ${leftovers.join(', ')}` : '；已回滚 CPP 与已上传图片（上传中断的图片可能留在素材库，可用 asset-library images 查 AWAITING_UPLOAD）';
                throw new Error(`CPP 截图上传失败: ${reason}${note}`);
            }
            return { cppId, localeId, screenshotsUploaded: uploaded.length, uploaded, createdPlacementIds,
                url: `https://apps.apple.com/us/app/id${this.appId}?ppid=${cppId}` };
        }

        // Deprecated screenshot-set flow, only when explicitly requested.
        const setResp = await this.client.post<{ data: { id: string } }>(
            '/appScreenshotSets',
            {
                data: {
                    type: 'appScreenshotSets',
                    attributes: { screenshotDisplayType: 'APP_IPHONE_65' },
                    relationships: {
                        appCustomProductPageLocalization: {
                            data: { type: 'appCustomProductPageLocalizations', id: localeId },
                        },
                    },
                },
            }
        );
        const screenshotSetId = setResp.data.id;

        // 3. Upload CPP image as #1, then template shots as #2-8
        let uploaded = 0;

        for (const shotPath of allShots) {
            await this.uploadScreenshot(screenshotSetId, shotPath);
            uploaded++;
            // Small delay to avoid overwhelming the API
            await new Promise((r) => setTimeout(r, 500));
        }

        return {
            cppId,
            localeId,
            screenshotSetId,
            screenshotsUploaded: uploaded,
            url: `https://apps.apple.com/us/app/id${this.appId}?ppid=${cppId}`,
        };
    }

    private async uploadScreenshot(setId: string, filePath: string): Promise<string> {
        const fileSize = statSync(filePath).size;
        const fileName = basename(filePath);
        const checksum = md5File(filePath);

        // Step 1: Reserve upload slot (no sourceFileChecksum in POST)
        const reserveBody = {
            data: {
                type: 'appScreenshots',
                attributes: { fileName, fileSize },
                relationships: {
                    appScreenshotSet: { data: { type: 'appScreenshotSets', id: setId } },
                },
            },
        };
        const reserveResp = await this.client.post<ScreenshotReserveResponse>(
            '/appScreenshots',
            reserveBody
        );
        const shotId = reserveResp.data.id;
        const ops: UploadOperation[] = reserveResp.data.attributes.uploadOperations || [];

        // Step 2: Upload bytes to S3 (proxy bypassed)
        const fileData = readFileSync(filePath);
        for (const op of ops) {
            const offset = op.offset ?? 0;
            const length = op.length ?? fileSize;
            const chunk = fileData.slice(offset, offset + length);
            const reqHeaders = Object.fromEntries(
                (op.requestHeaders ?? []).map((h) => [h.name, h.value])
            );
            await s3Client.request({
                method: op.method || 'PUT',
                url: op.url,
                headers: reqHeaders,
                data: chunk,
            });
        }

        const commitBody = {
            data: {
                type: 'appScreenshots',
                id: shotId,
                attributes: { uploaded: true, sourceFileChecksum: checksum },
            },
        };
        await this.client.patch(`/appScreenshots/${shotId}`, commitBody);

        return shotId;
    }
}
