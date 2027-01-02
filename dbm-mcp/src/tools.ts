import { ID_PATTERN, isPlainObject } from './pack.ts';
import type { ReadOnlyRecordStore } from './types.ts';

export const TOOL_NAME = 'dbm_read';

export const TOOLS = [
  {
    name: TOOL_NAME,
    title: '读取经营记录（只读）',
    description:
      '按稳定 ID 读取启动方已绑定的单一空间内的一条经营记录。省略 version 返回当前版；指定 version 返回该准确版本并标明是否仍为当前版。只能读取已绑定空间，不接受路径、企业、空间或权限字段。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 32, pattern: ID_PATTERN.source, description: '记录稳定 ID，如 M02' },
        version: { type: 'integer', minimum: 1, description: '准确版本号；省略取当前版' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
] as const;

export type ToolOutcome =
  | { ok: true; status: 'ok'; version: number; text: string }
  | { ok: false; status: 'not_found' | 'version_not_found' | 'invalid_arguments'; text: string };

type FailureStatus = 'not_found' | 'version_not_found' | 'invalid_arguments';

type ArgCheck = { ok: true; id: string; version: number | undefined } | { ok: false; reason: string };

const MESSAGES: Record<FailureStatus, string> = {
  not_found: '绑定空间内没有该记录。此结果不代表其他空间或原端存在或不存在记录。',
  version_not_found: '该记录在绑定空间内没有这个版本。',
  invalid_arguments: '参数无效：仅接受 id 和可选的正整数 version，不接受路径、企业、空间或权限字段。',
};

/** 服务端自行严检入参，不依赖客户端校验：仅允许 id 与可选 version。 */
function checkArgs(args: unknown): ArgCheck {
  if (!isPlainObject(args)) return { ok: false, reason: 'arguments_must_be_object_with_id' };
  for (const key of Object.keys(args)) {
    if (key !== 'id' && key !== 'version') return { ok: false, reason: 'unexpected_key' };
  }
  const { id, version } = args;
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) return { ok: false, reason: 'bad_id' };
  if (version !== undefined) {
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1 || version > 1_000_000) {
      return { ok: false, reason: 'bad_version' };
    }
  }
  return { ok: true, id, version: version as number | undefined };
}

function failure(status: FailureStatus, detail: string): ToolOutcome {
  const text = JSON.stringify({ error: { code: status.toUpperCase(), message: MESSAGES[status], detail } });
  return { ok: false, status, text };
}

export function callDbmRead(store: ReadOnlyRecordStore, args: unknown): ToolOutcome {
  const checked = checkArgs(args);
  if (!checked.ok) return failure('invalid_arguments', checked.reason);
  const result = store.read(checked.id, checked.version);
  if (!result.ok) {
    return failure(result.code === 'NOT_FOUND' ? 'not_found' : 'version_not_found', 'within_bound_space');
  }
  const r = result.record;
  const text = JSON.stringify({
    spaceId: store.spaceId,
    id: r.id,
    version: r.version,
    isCurrent: result.isCurrent,
    currentVersion: result.currentVersion,
    title: r.title,
    category: r.category,
    status: r.status,
    body: r.body,
    source: r.source,
    writtenAt: r.writtenAt,
  });
  return { ok: true, status: 'ok', version: r.version, text };
}
