/**
 * 正式个人试用入口的四个工具声明与服务端严检入参。
 * 工具入参不能指定路径、企业、空间、权限或会话；这些只能来自启动方与运行环境。
 */
import { ID_PATTERN } from './pack.ts';
import {
  CATEGORIES,
  CHANGE_KINDS,
  RELATION_KINDS,
  STATUSES,
  type ChangeKind,
  type RelationInput,
  type SaveInput,
} from './sqliteStore.ts';

export const FORMAL_TOOLS = [
  {
    name: 'dbm_search',
    title: '搜索经营记录',
    description:
      '在当前绑定的单一企业空间内搜索记录的标题、正文、类别和状态，只返回当前版的标识、标题、摘要、状态和版本。结果提示限用/失效与覆盖不足；未找到不代表其他空间或原端不存在。不接受路径、企业、空间或权限字段。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 200, description: '搜索词，按字面匹配标题、正文、类别或状态' },
        category: { type: 'string', enum: [...CATEGORIES], description: '可选，按类别精确过滤' },
        status: { type: 'string', enum: [...STATUSES], description: '可选，按状态精确过滤' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回上限，默认 20' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'dbm_read',
    title: '读取经营记录的准确版本',
    description:
      '按稳定 ID 读取当前版或指定准确版本，并返回该版本的有向关系。省略 version 取当前版，同时标明是否仍为当前版。历史版本不会被覆盖；未找到不代表其他空间或原端存在或不存在。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 32, pattern: ID_PATTERN.source, description: '记录稳定 ID' },
        version: { type: 'integer', minimum: 1, maximum: 1_000_000, description: '准确版本号；省略取当前版' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'dbm_save',
    title: '保存经营记录的新版本',
    description:
      '新建需 title、category、body。修订、限用、失效、补证均需 id、baseVersion、reason。限用和失效只加理由，补证只增补证据引用或关系。每次保存生成新版本并保留历史；同一 requestId 与相同内容重试返回原结果，不同内容返回冲突。写入前核权和核版本，冲突不静默覆盖。关系只引用本空间内的准确版本；外部证据只按引用保存，不读取外部路径。',
    inputSchema: {
      type: 'object',
      properties: {
        requestId: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$',
          description: '调用方生成的请求标识，用于原子去重和区分重试/冲突',
        },
        op: { type: 'string', enum: [...CHANGE_KINDS], description: 'create、revise、limit、invalidate、add_evidence' },
        id: { type: 'string', minLength: 1, maxLength: 32, pattern: ID_PATTERN.source, description: '记录稳定 ID；create 时可省略由服务生成' },
        baseVersion: { type: 'integer', minimum: 1, maximum: 1_000_000, description: '修订/限用/失效/补证必须提供的基准版' },
        title: { type: 'string', minLength: 1, maxLength: 200, description: '标题' },
        category: { type: 'string', enum: [...CATEGORIES], description: '类别' },
        status: { type: 'string', enum: [...STATUSES], description: '使用状态' },
        body: { type: 'string', minLength: 1, maxLength: 20_000, description: '自然语言正文，含判断、理由、例外和改判条件' },
        reason: { type: 'string', minLength: 1, maxLength: 2000, description: '修订、限用、失效或补证的理由' },
        evidenceRefs: {
          type: 'array',
          maxItems: 5,
          items: { type: 'string', minLength: 1, maxLength: 200 },
          description: '外部证据引用标签；只保存引用，不读取外部路径',
        },
        relations: {
          type: 'array',
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', minLength: 1, maxLength: 32, pattern: ID_PATTERN.source, description: '目标记录 ID' },
              version: { type: 'integer', minimum: 1, maximum: 1_000_000, description: '目标准确版本' },
              kind: { type: 'string', enum: [...RELATION_KINDS], description: 'reference 参考、adopted 实际采用、supports 支持、rebuts 反驳' },
              note: { type: 'string', minLength: 1, maxLength: 500, description: '可选关系说明' },
            },
            required: ['id', 'version', 'kind'],
            additionalProperties: false,
          },
          description: '本版本的有向关系；修订/限用/失效/补证会继承基准版已有关系',
        },
      },
      required: ['requestId', 'op'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'dbm_relations',
    title: '查询双向关系',
    description:
      '查询某条记录当前版或指定准确版本的可见双向有向关系，区分一般参考、实际采用、支持、反驳。返回目标/来源是否存在及是否仍为当前版；关系查询为空不代表没有外部副本或未记录的采用。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 32, pattern: ID_PATTERN.source, description: '记录稳定 ID' },
        version: { type: 'integer', minimum: 1, maximum: 1_000_000, description: '准确版本号；省略取当前版' },
        direction: { type: 'string', enum: ['both', 'out', 'in'], description: '默认 both' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
] as const;

export const FORMAL_TOOL_NAMES = FORMAL_TOOLS.map((t) => t.name);

export type Parsed<T> = { ok: true; value: T } | { ok: false; detail: string };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function onlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(obj).every((k) => allowed.includes(k));
}

function text(v: unknown, min: number, max: number): v is string {
  return typeof v === 'string' && v.trim().length >= min && v.length <= max && !/[\uD800-\uDFFF]/u.test(v) && !v.includes('\0');
}

function int(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
}

function oneOf<T extends string>(v: unknown, values: readonly T[]): v is T {
  return typeof v === 'string' && (values as readonly string[]).includes(v);
}

export interface SearchArgs {
  query: string;
  category?: string;
  status?: string;
  limit?: number;
}

export function parseSearchArgs(args: unknown): Parsed<SearchArgs> {
  if (!isPlainObject(args)) return { ok: false, detail: 'object_required' };
  if (!onlyKeys(args, ['query', 'category', 'status', 'limit'])) return { ok: false, detail: 'unexpected_key' };
  if (!text(args.query, 1, 200)) return { ok: false, detail: 'bad_query' };
  if (args.category !== undefined && !oneOf(args.category, CATEGORIES)) return { ok: false, detail: 'bad_category' };
  if (args.status !== undefined && !oneOf(args.status, STATUSES)) return { ok: false, detail: 'bad_status' };
  if (args.limit !== undefined && !int(args.limit, 1, 50)) return { ok: false, detail: 'bad_limit' };
  return {
    ok: true,
    value: {
      query: args.query,
      ...(args.category === undefined ? {} : { category: args.category }),
      ...(args.status === undefined ? {} : { status: args.status }),
      ...(args.limit === undefined ? {} : { limit: args.limit }),
    },
  };
}

export interface ReadArgs {
  id: string;
  version?: number;
}

export function parseReadArgs(args: unknown): Parsed<ReadArgs> {
  if (!isPlainObject(args)) return { ok: false, detail: 'object_required' };
  if (!onlyKeys(args, ['id', 'version'])) return { ok: false, detail: 'unexpected_key' };
  if (typeof args.id !== 'string' || !ID_PATTERN.test(args.id)) return { ok: false, detail: 'bad_id' };
  if (args.version !== undefined && !int(args.version, 1, 1_000_000)) return { ok: false, detail: 'bad_version' };
  return { ok: true, value: { id: args.id, ...(args.version === undefined ? {} : { version: args.version }) } };
}

export interface RelationsArgs {
  id: string;
  version?: number;
  direction?: 'both' | 'out' | 'in';
}

export function parseRelationsArgs(args: unknown): Parsed<RelationsArgs> {
  if (!isPlainObject(args)) return { ok: false, detail: 'object_required' };
  if (!onlyKeys(args, ['id', 'version', 'direction'])) return { ok: false, detail: 'unexpected_key' };
  if (typeof args.id !== 'string' || !ID_PATTERN.test(args.id)) return { ok: false, detail: 'bad_id' };
  if (args.version !== undefined && !int(args.version, 1, 1_000_000)) return { ok: false, detail: 'bad_version' };
  if (args.direction !== undefined && !oneOf(args.direction, ['both', 'out', 'in'] as const)) {
    return { ok: false, detail: 'bad_direction' };
  }
  return {
    ok: true,
    value: {
      id: args.id,
      ...(args.version === undefined ? {} : { version: args.version }),
      ...(args.direction === undefined ? {} : { direction: args.direction }),
    },
  };
}

function parseRelation(raw: unknown): Parsed<RelationInput> {
  if (!isPlainObject(raw)) return { ok: false, detail: 'bad_relation' };
  if (!onlyKeys(raw, ['id', 'version', 'kind', 'note'])) return { ok: false, detail: 'bad_relation_key' };
  if (typeof raw.id !== 'string' || !ID_PATTERN.test(raw.id)) return { ok: false, detail: 'bad_relation_id' };
  if (!int(raw.version, 1, 1_000_000)) return { ok: false, detail: 'bad_relation_version' };
  if (!oneOf(raw.kind, RELATION_KINDS)) return { ok: false, detail: 'bad_relation_kind' };
  if (raw.note !== undefined && !text(raw.note, 1, 500)) return { ok: false, detail: 'bad_relation_note' };
  return {
    ok: true,
    value: {
      id: raw.id,
      version: raw.version,
      kind: raw.kind,
      ...(raw.note === undefined ? {} : { note: raw.note }),
    },
  };
}

export function parseSaveArgs(args: unknown): Parsed<SaveInput> {
  if (!isPlainObject(args)) return { ok: false, detail: 'object_required' };
  if (!onlyKeys(args, [
    'requestId',
    'op',
    'id',
    'baseVersion',
    'title',
    'category',
    'status',
    'body',
    'reason',
    'evidenceRefs',
    'relations',
  ])) {
    return { ok: false, detail: 'unexpected_key' };
  }
  if (typeof args.requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(args.requestId)) {
    return { ok: false, detail: 'bad_request_id' };
  }
  if (!oneOf(args.op, CHANGE_KINDS)) return { ok: false, detail: 'bad_op' };
  if (args.id !== undefined && (typeof args.id !== 'string' || !ID_PATTERN.test(args.id))) {
    return { ok: false, detail: 'bad_id' };
  }
  if (args.baseVersion !== undefined && !int(args.baseVersion, 1, 1_000_000)) {
    return { ok: false, detail: 'bad_base_version' };
  }
  if (args.title !== undefined && !text(args.title, 1, 200)) return { ok: false, detail: 'bad_title' };
  if (args.category !== undefined && !oneOf(args.category, CATEGORIES)) return { ok: false, detail: 'bad_category' };
  if (args.status !== undefined && !oneOf(args.status, STATUSES)) return { ok: false, detail: 'bad_status' };
  if (args.body !== undefined && !text(args.body, 1, 20_000)) return { ok: false, detail: 'bad_body' };
  if (args.reason !== undefined && !text(args.reason, 1, 2000)) return { ok: false, detail: 'bad_reason' };
  if (args.evidenceRefs !== undefined) {
    if (!Array.isArray(args.evidenceRefs) || args.evidenceRefs.length > 5) {
      return { ok: false, detail: 'bad_evidence_refs' };
    }
    for (const ref of args.evidenceRefs) if (!text(ref, 1, 200)) return { ok: false, detail: 'bad_evidence_ref' };
  }
  let relations: SaveInput['relations'] = [];
  if (args.relations !== undefined) {
    if (!Array.isArray(args.relations) || args.relations.length > 20) {
      return { ok: false, detail: 'bad_relations' };
    }
    for (const raw of args.relations) {
      const parsed = parseRelation(raw);
      if (!parsed.ok) return parsed;
      relations.push(parsed.value);
    }
  }
  const base = {
    requestId: args.requestId,
    op: args.op as ChangeKind,
    ...(args.id === undefined ? {} : { id: args.id }),
    ...(args.baseVersion === undefined ? {} : { baseVersion: args.baseVersion }),
    ...(args.title === undefined ? {} : { title: args.title }),
    ...(args.category === undefined ? {} : { category: args.category }),
    ...(args.status === undefined ? {} : { status: args.status }),
    ...(args.body === undefined ? {} : { body: args.body }),
    ...(args.reason === undefined ? {} : { reason: args.reason }),
    ...(args.evidenceRefs === undefined ? {} : { evidenceRefs: args.evidenceRefs as string[] }),
    ...(relations.length === 0 ? {} : { relations }),
  };
  if (args.op === 'create') {
    if (args.title === undefined || args.category === undefined || args.body === undefined) {
      return { ok: false, detail: 'create_requires_title_category_body' };
    }
    if (args.baseVersion !== undefined) return { ok: false, detail: 'create_has_no_base' };
  } else {
    if (args.id === undefined || args.baseVersion === undefined) {
      return { ok: false, detail: 'requires_id_and_base' };
    }
    if (args.reason === undefined) return { ok: false, detail: 'requires_reason' };
    if (args.op === 'limit' || args.op === 'invalidate') {
      if (
        args.title !== undefined ||
        args.category !== undefined ||
        args.status !== undefined ||
        args.body !== undefined ||
        args.evidenceRefs !== undefined ||
        args.relations !== undefined
      ) {
        return { ok: false, detail: 'only_reason_allowed' };
      }
    }
    if (args.op === 'add_evidence') {
      if (args.title !== undefined || args.category !== undefined || args.status !== undefined || args.body !== undefined) {
        return { ok: false, detail: 'only_evidence_allowed' };
      }
      if (!relations.length && !base.evidenceRefs?.length) {
        return { ok: false, detail: 'add_evidence_requires_reference' };
      }
    }
  }
  return { ok: true, value: base };
}
