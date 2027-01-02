import type { ReviewSubmissionPort } from './review-submission-manager.js';
import { checkExpected } from './expected.js';
import { readOne, type Resource, type SingleKind } from './resources.js';

const enc = encodeURIComponent;
// GET /reviewSubmissions/{id}/items, OpenAPI 4.6.1
export const itemInclude = [
    'appStoreVersion', 'appCustomProductPageVersion', 'appStoreVersionExperiment', 'appStoreVersionExperimentV2',
    'appEvent', 'appAssetLibraryImage', 'appAssetLibraryVideo', 'backgroundAssetVersion',
    'gameCenterAchievementVersion', 'gameCenterActivityVersion', 'gameCenterChallengeVersion',
    'gameCenterLeaderboardSetVersion', 'gameCenterLeaderboardVersion', 'inAppPurchaseVersion',
    'subscriptionVersion', 'subscriptionGroupVersion', 'retentionMessageVersion',
].join(',');
const link = (type: string, id: string) => ({ data: { type, id } });

export class TargetAppMismatch extends Error {}

// Absence from the app's list alone cannot distinguish a foreign event from a missing one.
export async function verifyEventExists(reader: { get(path: string): Promise<unknown> }, id: string) {
    const response = await reader.get(`/appEvents/${enc(id)}`) as { data?: Resource };
    if (response?.data?.type !== 'appEvents' || response.data.id !== id) throw new Error(`无法核实 appEvents/${id}`);
}

async function checkTarget(port: ReviewSubmissionPort, kind: SingleKind, id: string, app: string) {
    if (kind === 'appEvent') {
        const events = await port.getAllPages<Resource>(`/apps/${enc(app)}/appEvents`, { limit: 200 }, { strict: true });
        if (events.some((e) => e.type === 'appEvents' && e.id === id)) return;
        if (events.some((e) => e?.type !== 'appEvents' || !e.id)) throw new Error('无法核实活动列表');
        await verifyEventExists(port, id);
        throw new TargetAppMismatch(`事件 ${id} 不属于 app ${app}`);
    } else {
        const version = await readOne(port, 'appCustomProductPageVersions', id, 'appCustomProductPage');
        const page = version.relationships?.appCustomProductPage?.data;
        if (page?.id && page.type === 'appCustomProductPages') {
            const owner = (await readOne(port, page.type, page.id, 'app')).relationships?.app?.data;
            if (owner?.type === 'apps' && typeof owner.id === 'string' && owner.id) {
                if (owner.id === app) return;
                throw new TargetAppMismatch(`CPP 版本 ${id} 不属于 app ${app}`);
            }
        }
    }
    throw new Error(`无法确认 ${kind} ${id} 属于 app ${app}`);
}

function onlyTarget(items: Resource[], kind: SingleKind, id: string) {
    if (items.length !== 1) return false;
    const item = items[0]!;
    const rels = item?.relationships;
    if (!rels || !item.id || item.type !== 'reviewSubmissionItems') return false;
    if (item.attributes?.state !== undefined && item.attributes.state !== 'READY_FOR_REVIEW') return false;
    const target = rels[kind]?.data;
    return target?.type === kind + 's' && target.id === id
        && Object.entries(rels).every(([key, rel]) => key === kind || rel?.data == null);
}

export class DraftError extends Error {
    constructor(readonly context: string, readonly cause: unknown) {
        super(`${context}：${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
}

/** Never append to an existing draft. Only a newly-created, verified empty draft may receive a POST. */
export async function submitSingle(port: ReviewSubmissionPort, kind: SingleKind, id: string, app: string, expected?: unknown) {
    await checkTarget(port, kind, id, app);
    if (expected !== undefined) await checkExpected(port, kind, id, expected);
    const drafts = () => port.getAllPages<Resource>('/reviewSubmissions',
        { 'filter[app]': app, 'filter[state]': 'READY_FOR_REVIEW', limit: 200 }, { strict: true });
    const ready = await drafts();
    const ids = (rows: Resource[]) => rows.map((r) => r?.id || '(unknown)').join(', ');
    if (ready.length > 1) throw new Error(`多个 READY_FOR_REVIEW 草稿，已停止：${ids(ready)}`);
    const fresh = !ready.length;
    let draftId: string;
    if (fresh) {
        try {
            const response = await port.post<{ data?: Resource }>('/reviewSubmissions', {
                data: { type: 'reviewSubmissions', relationships: { app: link('apps', app) } },
            });
            draftId = port.preview ? '{created-reviewSubmission.id}' : response?.data?.id ?? '';
            if (!draftId || typeof draftId !== 'string') throw new Error('创建 reviewSubmission 未返回 id');
            if (!port.preview && response.data?.type !== 'reviewSubmissions') {
                throw new Error(`返回的草稿 ${draftId} 类型无法确认`);
            }
        } catch (error) {
            // A concurrent creator may have won the race. Discover ids for diagnostics only.
            const known = await drafts().then(ids).catch(() => '');
            throw new DraftError(`创建草稿失败，READY_FOR_REVIEW 草稿编号：${known || '未取得'}`, error);
        }
    } else {
        const candidate = ready[0]!;
        if (!candidate?.id || typeof candidate.id !== 'string' || candidate.type !== 'reviewSubmissions' || candidate.attributes?.state !== 'READY_FOR_REVIEW') {
            throw new Error(`无法确认草稿：${ids(ready)}`);
        }
        draftId = candidate.id;
    }
    const path = `/reviewSubmissions/${enc(draftId)}`;
    const itemsPath = `${path}/items`;
    const itemParams = { include: itemInclude, limit: 200 };
    async function inspect(empty: boolean) {
        if (port.preview && fresh) {
            port.planRead?.(path, { include: 'app' }, '新建后核对草稿状态和 App');
            port.planRead?.(itemsPath, itemParams, empty ? '必须为空' : '提交前必须恰好只有目标一项');
            return;
        }
        const submission = await readOne(port, 'reviewSubmissions', draftId, 'app');
        const owner = submission.relationships?.app?.data;
        if (owner?.type !== 'apps' || owner.id !== app || submission.attributes?.state !== 'READY_FOR_REVIEW') {
            throw new Error('草稿 App 或状态不符');
        }
        const items = await port.getAllPages<Resource>(itemsPath, itemParams, { strict: true });
        if (empty ? items.length !== 0 : !onlyTarget(items, kind, id)) {
            throw new Error(`草稿有 ${items.length} 项，预期${empty ? '新草稿为空' : '仅含 ' + kind + ' ' + id}，已停止`);
        }
    }

    try {
        await inspect(fresh);
        if (fresh) {
            await port.post('/reviewSubmissionItems', {
                data: { type: 'reviewSubmissionItems', relationships: {
                    reviewSubmission: link('reviewSubmissions', draftId), [kind]: link(kind + 's', id),
                } },
            });
        }
        if (expected !== undefined) await checkExpected(port, kind, id, expected);
        // The last network operation before PATCH must be a complete, fresh item read.
        await inspect(false);
        const result = await port.patch<{ data?: Resource }>(path, {
            data: { type: 'reviewSubmissions', id: draftId, attributes: { submitted: true } },
        });
        if (!port.preview && (result?.data?.id !== draftId || result.data.type !== 'reviewSubmissions')) {
            throw new Error('已发出提交请求，返回的提审编号或类型不符，请核实状态');
        }
        return result?.data ?? { id: draftId, appId: app, targetId: id };
    } catch (error) {
        throw new DraftError(`${fresh ? '本次新建' : '已有'}草稿 ${draftId}`, error);
    }
}
