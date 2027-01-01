import type { ReviewSubmissionPort } from './review-submission-manager.js';

export type SingleKind = 'appEvent' | 'appCustomProductPageVersion';
type RecordRef = { type: string; id: string };
export type Resource = RecordRef & {
    attributes?: Record<string, unknown>;
    relationships?: Record<string, { data?: RecordRef | null }>;
};
const enc = encodeURIComponent;

export async function readOne(port: ReviewSubmissionPort, type: string, id: string, relation?: string) {
    const { data } = await port.get<{ data: Resource }>(`/${type}/${enc(id)}`, relation ? { include: relation } : undefined);
    if (!data || data.id !== id || data.type !== type) throw new Error(`无法核实 ${type}/${id}`);
    return data;
}
