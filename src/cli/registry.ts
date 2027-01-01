import { toJSONSchema, z } from 'zod';
import { loadToolCatalog, type CollectedTool } from '../mcp/tools/index.js';
import { TOOL_META, mechanicalAlias, type ToolMeta } from './meta.js';
import { KEYWORD_GUARD_TOOLS } from './keyword-guard.js';
import { ONLY_APP_TOOLS } from './only-app.js';

type CliTool = Pick<CollectedTool, 'name' | 'description' | 'inputSchema'>;
const cppVersionId = z.string().regex(/^[a-zA-Z0-9_-]+$/).describe('Custom product page version ID');
const cliOnly: CliTool[] = [
    {
        name: 'appstore_set_cpp_deep_link',
        description: 'Set the deep link on a CPP version and verify it by reading it back.',
        inputSchema: z.object({ cppVersionId, deepLink: z.string().url().regex(/^\S+$/) }),
    },
    {
        name: 'appstore_submit_cpp',
        description: 'Submit a CPP version as the only review submission item.',
        inputSchema: z.object({ cppVersionId, appId: z.string().min(1) }),
    },
];

// Extend the CLI copy only. Preserve the MCP schema refinements (e.g. exactly one localization).
function cliSchema(tool: CliTool): unknown {
    if (!ONLY_APP_TOOLS.has(tool.name)) return tool.inputSchema;
    const schema = asParser(tool.inputSchema);
    if (!(schema instanceof z.ZodObject)) throw new Error(`Expected object schema for ${tool.name}`);
    const submit = tool.name === 'appstore_submit_event' || tool.name === 'appstore_submit_cpp';
    return schema.safeExtend({
        onlyApp: z.string().regex(/^[a-zA-Z0-9_-]+$/).optional().describe('Verify every target belongs to this app before writing'),
        ...(submit ? { expected: z.string().min(1).optional().describe('Exact content manifest (inline JSON or @file)') } : {}),
    });
}

export interface CatalogEntry {
    tool: CliTool;
    meta: ToolMeta;
    command: string | null;
    aliases: string[];
}

export interface ToolJsonItem {
    command: string | null;
    aliases: string[];
    mcp_tool: string | null;
    kind: 'read' | 'write';
    risk: 'normal' | 'high';
    params: unknown;
    description: string;
    reason?: string;
    capability?: string;
    owner?: string;
}

let entriesCache: CatalogEntry[] | null = null;

export function catalogEntries(): CatalogEntry[] {
    if (entriesCache) return entriesCache;
    const tools = [...loadToolCatalog(), ...cliOnly];
    entriesCache = tools.map((tool) => {
        const meta = TOOL_META[tool.name];
        if (!meta) throw new Error(`MCP 工具 ${tool.name} 没有 CLI 映射`);
        const aliases = [...new Set([mechanicalAlias(tool.name), ...(meta.aliases ?? [])])];
        return { tool: { ...tool, inputSchema: cliSchema(tool) }, meta, command: meta.command, aliases };
    });
    const missing = Object.keys(TOOL_META).filter((name) => !tools.some((tool) => tool.name === name));
    if (missing.length) throw new Error(`CLI 映射没有对应的 MCP 工具: ${missing.join(', ')}`);
    return entriesCache;
}

export function toolsJson(): ToolJsonItem[] {
    return catalogEntries()
        .map((entry) => {
            const item: ToolJsonItem = {
                command: entry.command,
                aliases: entry.aliases,
                mcp_tool: cliOnly.some((tool) => tool.name === entry.tool.name) ? null : entry.tool.name,
                kind: entry.meta.kind,
                risk: entry.meta.risk,
                params: schemaToJson(entry.tool.inputSchema),
                description: entry.tool.description,
            };
            if (entry.command === null) {
                item.reason = entry.meta.reason ?? 'stateless';
                if (entry.meta.capability) item.capability = entry.meta.capability;
                if (entry.meta.owner) item.owner = entry.meta.owner;
            }
            return item;
        })
        .sort((a, b) => (a.mcp_tool ?? a.command!).localeCompare(b.mcp_tool ?? b.command!));
}

export function resolveCommand(positionals: string[]): CatalogEntry | undefined {
    if (positionals.length === 0) return undefined;
    const entries = catalogEntries();
    const two = `${positionals[0]} ${positionals[1] ?? ''}`.trim();
    const byCommand = entries.find((entry) => entry.command === two);
    if (byCommand) return byCommand;
    const joined = positionals.join(' ');
    // A two-word alias may be followed by a positional id: `version-localization update <id>`.
    const byAlias = entries.find((entry) => entry.aliases.some((alias) => alias === joined || joined.startsWith(alias + ' ') && alias.includes(' ') || alias === positionals[0]));
    if (byAlias) return byAlias;
    return entries.find((entry) => entry.command === positionals[0]);
}

export function commandPositionals(entry: CatalogEntry, positionals: string[]): string[] {
    if (entry.command && positionals.join(' ').startsWith(entry.command)) {
        return positionals.slice(entry.command.split(' ').length);
    }
    if (entry.aliases.includes(positionals.join(' ')) || entry.aliases.includes(positionals[0] ?? '')) {
        if (entry.aliases.includes(positionals[0] ?? '') && positionals[0]?.includes(' ') !== true) {
            const alias = entry.aliases.find((item) => item === positionals[0]);
            if (alias && !alias.includes(' ')) return positionals.slice(1);
        }
        const full = entry.aliases.find((alias) => alias === positionals.join(' '));
        if (full) return [];
        const prefix = entry.aliases.find((alias) => positionals.join(' ').startsWith(alias + ' ') || positionals.join(' ') === alias);
        if (prefix) return positionals.slice(prefix.split(' ').length);
    }
    return positionals.slice(entry.command?.split(' ').length ?? 1);
}

export function helpText(resource?: string, verb?: string): string {
    const entries = catalogEntries().filter((entry) => entry.command);
    if (!resource) {
        const resources = [...new Set(entries.map((entry) => entry.command!.split(' ')[0]!))].sort();
        return [
            'ascli <resource> <verb> [id] [flags]',
            'ascli tools --json',
            'ascli auth check',
            'ascli smoke --output <path>',
            '',
            'Resources:',
            ...resources.map((name) => `  ${name}`),
            '',
            'Global flags: --format json|ndjson|table --fields a,b.c --limit N --all --yes --verbose --help',
            'Writes default to dry-run. --yes executes. High-risk app commands need --confirm <app-id> (checked against the resource). User commands need --confirm <userId|email>.',
        ].join('\n');
    }

    const matches = entries.filter((entry) => entry.command!.split(' ')[0] === resource);
    if (matches.length === 0) return `未知 resource: ${resource}`;
    if (!verb) {
        return [
            `ascli ${resource} <verb>`,
            '',
            ...matches.map((entry) => `  ${entry.command}  ${entry.tool.description}`),
        ].join('\n');
    }

    const entry = matches.find((item) => item.command === `${resource} ${verb}`);
    if (!entry) return `未知命令: ${resource} ${verb}`;
    const schema = asParser(entry.tool.inputSchema);
    const shape = objectShape(entry.tool.inputSchema);
    const lines = [
        `ascli ${entry.command}${entry.meta.idParam ? ' <id>' : ''}`,
        entry.tool.description,
        '',
        `kind: ${entry.meta.kind}  risk: ${entry.meta.risk}`,
        entry.meta.kind === 'write' ? '默认 dry-run；真正执行加 --yes。' : '',
        KEYWORD_GUARD_TOOLS.has(entry.tool.name)
            ? 'keywords 保护：请求里带 keywords 字段时必须加 --allow-keywords，否则拒绝（exit 2）。只改 whatsNew/description/promotionalText 时不要把 list 出来的整条记录原样回传。'
            : '',
        entry.meta.risk === 'high' && entry.meta.confirm === 'user'
            ? '高风险：--yes 之外还要 --confirm <userId 或 email>，必须等于目标。'
            : '',
        entry.meta.risk === 'high' && entry.meta.confirm !== 'user'
            ? '高风险：--yes 之外还要 --confirm <app-id>。写入前按 Apple 规范里的关系链只读 GET 目标资源，确认所属 app 与 --confirm 一致（dry-run 输出的 confirm_reads 列出这些 GET）。'
            : '',
        entry.tool.name === 'appstore_respond_to_review' || entry.tool.name === 'appstore_delete_review_response'
            ? '归属校验：--yes 时分页读完 GET /apps/{confirm}/customerReviews，列表里必须有这条 reviewId。--confirm 与 --app 相同不算归属。'
            : '',
        entry.tool.name === 'appstore_update_phased_release' || entry.tool.name === 'appstore_delete_phased_release'
            ? '归属校验：--yes 时还要 --version-id <appStoreVersionId>（Apple 没有 GET phased release，只能从版本反查）。'
            : '',
        entry.tool.name === 'appstore_cancel_review'
            ? '可用 reviewSubmissionId、--version-id 或 --app-id 定位；无法唯一定位时拒绝撤审。'
            : '',
        entry.tool.name === 'appstore_upload_screenshots'
            ? '默认走 App Asset Library，指定 --placement-group；--replace-existing true 会删除旧 placement，属高风险。--legacy 使用已弃用的截图集 API。'
            : '',
        '参数:',
    ];
    if (shape) {
        for (const [key, field] of Object.entries(shape)) {
            const description = typeof (field as { description?: string }).description === 'string'
                ? (field as { description: string }).description
                : fieldDescription(field);
            const required = isRequired(field) ? '必填' : '可选';
            const positional = entry.meta.idParam === key ? '（位置参数）' : '';
            lines.push(`  --${camelToKebab(key)}  ${required}${positional}  ${description}`.trimEnd());
        }
    } else {
        lines.push('  （见 tools --json 的 params）');
    }
    if (entry.aliases.length) lines.push('', `别名: ${entry.aliases.join(', ')}`);
    void schema;
    return lines.filter((line) => line !== '').join('\n');
}

export function asParser(schema: unknown): z.ZodType {
    if (schema && typeof (schema as { safeParse?: unknown }).safeParse === 'function') return schema as z.ZodType;
    return z.object((schema ?? {}) as z.ZodRawShape);
}

export function objectShape(schema: unknown): Record<string, z.ZodType> | undefined {
    const seen = new Set<unknown>();
    let current: unknown = schema;
    while (current && typeof current === 'object' && !seen.has(current)) {
        seen.add(current);
        const shape = (current as { shape?: unknown }).shape;
        if (shape && typeof shape === 'object') return shape as Record<string, z.ZodType>;
        const record = current as { def?: { schema?: unknown; innerType?: unknown }; _def?: { schema?: unknown; innerType?: unknown } };
        current = record.def?.schema || record.def?.innerType || record._def?.schema || record._def?.innerType;
    }
    if (schema && typeof schema === 'object' && typeof (schema as { safeParse?: unknown }).safeParse !== 'function') {
        return schema as Record<string, z.ZodType>;
    }
    return undefined;
}

function schemaToJson(schema: unknown): unknown {
    try {
        return toJSONSchema(asParser(schema) as never);
    } catch {
        return { type: 'object' };
    }
}

function isRequired(field: z.ZodType): boolean {
    return !field.safeParse(undefined).success;
}

function fieldDescription(field: unknown): string {
    const def = (field as { description?: string; def?: { description?: string } }).description
        ?? (field as { def?: { description?: string } }).def?.description;
    return def ?? '';
}

function camelToKebab(value: string): string {
    return value.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`);
}
