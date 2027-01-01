import type { ReviewSubmissionPort } from './review-submission-manager.js';
import { readOne, type SingleKind, type Resource } from './resources.js';

type Fields = Record<string, unknown>;
const enc = encodeURIComponent;
const eventFields = ['referenceName', 'badge', 'deepLink', 'purchaseRequirement', 'primaryLocale', 'priority', 'purpose', 'territorySchedules'];

function fields(resource: Resource, keys: string[]) {
    const attrs = resource.attributes;
    if (!isObject(attrs)) throw new Error(`${resource.type}/${resource.id} 缺少 attributes`);
    // Optional Apple fields still need an explicit null in the manifest.
    return Object.fromEntries(keys.map((key) => [key, attrs[key] ?? null]));
}

function isObject(value: unknown): value is Fields {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function required(value: unknown, name: string): string {
    if (typeof value !== 'string' || !value.trim()) throw new Error(`无法核对 ${name}`);
    return value;
}

async function list(port: ReviewSubmissionPort, path: string, params?: Fields) {
    const rows = await port.getAllPages<Resource>(path, { ...params, limit: 200 }, { strict: true });
    const collection = path.split('/').at(-1);
    const type = collection === 'placements' ? 'appAssetLibraryPlacements'
        : collection === 'localizations' ? 'appEventLocalizations' : collection;
    const seen = new Set<string>();
    for (const row of rows) {
        if (!row?.id || row.type !== type || seen.has(row.id)) throw new Error(`${path} 返回无效或重复的资源`);
        seen.add(row.id);
    }
    return rows;
}

// Apple provides no sourceFileChecksum on library images or legacy event screenshots.
// Pin the server-side resource id plus processed metadata, never just a filename.
function imageIdentity(image: Resource) {
    const asset = image.attributes?.imageAsset;
    const fileSize = image.attributes?.fileSize;
    if (!isObject(asset) || ![fileSize, asset.width, asset.height].every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0)) {
        throw new Error(`无法核对图片 ${image.id} 的 fileSize/width/height`);
    }
    return { imageId: image.id, fileSize, width: asset.width, height: asset.height };
}

async function readPlacements(port: ReviewSubmissionPort, path: string) {
    const groups: Record<string, Fields[]> = Object.create(null);
    const rows = await list(port, path + '/placements', { include: 'image,video', sort: 'placementGroupPosition' });
    for (const placement of rows) {
        const image = placement.relationships?.image?.data;
        if (placement.relationships?.video?.data || placement.attributes?.mediaType === 'VIDEO'
            || !image?.id || image.type !== 'appAssetLibraryImages') {
            throw new Error(`无法核对 placement ${placement.id}，仅支持图片`);
        }
        const group = required(placement.attributes?.placementGroup, 'placementGroup');
        const placementType = required(placement.attributes?.placementType, 'placementType');
        const record = await readOne(port, image.type, image.id);
        const specId = required(record.attributes?.specId, `图片 ${image.id} specId`);
        (groups[group] ??= []).push({ placementType, specId, ...imageIdentity(record) });
    }
    return groups;
}

async function readScreenshots(port: ReviewSubmissionPort, path: string, event: boolean) {
    const groups: Record<string, unknown[]> = Object.create(null);
    if (event) {
        for (const shot of await list(port, path + '/appEventScreenshots')) {
            const kind = required(shot.attributes?.appEventAssetType, 'appEventAssetType');
            (groups[kind] ??= []).push(imageIdentity(shot));
        }
    } else {
        for (const set of await list(port, path + '/appScreenshotSets')) {
            const display = required(set.attributes?.screenshotDisplayType, 'screenshotDisplayType');
            if (groups[display]) throw new Error(`截图组重复：${display}`);
            const shots = await list(port, `/appScreenshotSets/${enc(set.id)}/appScreenshots`);
            groups[display] = shots.map((shot) => {
                const md5 = required(shot.attributes?.sourceFileChecksum, `截图 ${shot.id} sourceFileChecksum`);
                if (!/^[0-9a-f]{32}$/i.test(md5)) throw new Error(`截图 ${shot.id} sourceFileChecksum 无效`);
                return md5.toLowerCase();
            });
        }
    }
    return groups;
}

// Compare both directions, including absent keys, array positions and unexpected locales.
// Report paths, without copying the content of a private manifest into logs.
function diff(expected: unknown, actual: unknown, path: string, errors: string[]) {
    if (expected === actual) return;
    if (Array.isArray(expected) && Array.isArray(actual)) {
        for (let i = 0; i < Math.max(expected.length, actual.length); i++) {
            diff(expected[i], actual[i], `${path}[${i}]`, errors);
        }
    } else if (isObject(expected) && isObject(actual)) {
        for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
            diff(Object.hasOwn(expected, key) ? expected[key] : undefined, Object.hasOwn(actual, key) ? actual[key] : undefined,
                path ? path + '.' + key : key, errors);
        }
    } else {
        errors.push(`${path} (${expected === undefined ? '清单缺项' : actual === undefined ? '线上缺项' : '值不同'})`);
    }
}

export async function checkExpected(port: ReviewSubmissionPort, kind: SingleKind, id: string, expected: unknown) {
    const event = kind === 'appEvent';
    const target = await readOne(port, kind + 's', id);
    const path = `/${target.type}/${enc(id)}/${event ? 'localizations' : 'appCustomProductPageLocalizations'}`;
    const localizations: Fields = Object.create(null);
    const rows = await list(port, path);
    if (!rows.length) throw new Error(`${path} 无本地化，无法核对`);
    for (const row of rows) {
        const locale = required(row.attributes?.locale, 'locale');
        if (Object.hasOwn(localizations, locale)) throw new Error(`重复的 locale：${locale}`);
        const base = `/${row.type}/${enc(row.id)}`;
        const keys = event ? ['name', 'shortDescription', 'longDescription'] : ['promotionalText'];
        if (event && row.attributes && 'promotionalText' in row.attributes) keys.push('promotionalText');
        localizations[locale] = {
            fields: fields(row, keys),
            placements: await readPlacements(port, base),
            screenshots: await readScreenshots(port, base, event),
        };
    }
    const actual = { targetId: id, fields: fields(target, event ? eventFields : ['deepLink']), localizations };
    const errors: string[] = [];
    diff(expected, actual, '', errors);
    if (errors.length) throw new Error(`--expected 不匹配：${errors.join('，')}`);
}
