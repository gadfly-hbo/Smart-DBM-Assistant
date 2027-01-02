import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { MemoryRecordStore, recordKey } from './store.ts';
import type { LoadResult, RecordView } from './types.ts';

export const PACK_SCHEMA = 'dbm-mcp/synthetic-pack@1';
/** 稳定 ID 仅作映射键，永不拼入路径。 */
export const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
export const SPACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_PACK_BYTES = 2 * 1024 * 1024;
const MAX_RECORDS = 1000;
const MAX_BODY = 20_000;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const RECORD_KEYS = ['id', 'version', 'title', 'category', 'status', 'body', 'source', 'writtenAt'];

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export interface Binding {
  path: string;
  spaceId: string;
}

/** 绑定只来自启动方环境变量；缺任一项、非绝对路径或格式不符都视为未绑定。 */
export function parseBinding(env: Record<string, string | undefined>): Binding | null {
  const filePath = env.DBM_MCP_SPACE;
  const spaceId = env.DBM_MCP_SPACE_ID;
  if (typeof filePath !== 'string' || filePath.length === 0) return null;
  if (!path.isAbsolute(filePath)) return null;
  if (typeof spaceId !== 'string' || !SPACE_ID_PATTERN.test(spaceId)) return null;
  return { path: filePath, spaceId };
}

type RecordCheck = { ok: true; record: RecordView } | { ok: false; code: 'PACK_INVALID' };

function isText(v: unknown, min: number, max: number): v is string {
  return typeof v === 'string' && v.length >= min && v.length <= max && !v.includes('\0');
}

function validateRecord(item: unknown): RecordCheck {
  const bad: RecordCheck = { ok: false, code: 'PACK_INVALID' };
  if (!isPlainObject(item)) return bad;
  for (const key of Object.keys(item)) if (!RECORD_KEYS.includes(key)) return bad;
  const { id, version, title, category, status, body, source, writtenAt } = item;
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) return bad;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return bad;
  if (!isText(title, 1, 200) || !isText(category, 1, 50) || !isText(status, 1, 50)) return bad;
  if (!isText(body, 1, MAX_BODY)) return bad;
  if (!isPlainObject(source) || source.kind !== 'synthetic' || !isText(source.ref, 1, 100)) return bad;
  if (Object.keys(source).length !== 2) return bad;
  if (typeof writtenAt !== 'string' || !ISO_TIME.test(writtenAt)) return bad;
  return {
    ok: true,
    record: {
      id,
      version,
      title,
      category,
      status,
      body,
      source: { kind: 'synthetic', ref: source.ref },
      writtenAt,
    },
  };
}

/**
 * 加载并校验启动方批准的合成记录包。任一不符即整体拒绝，不部分加载。
 * 只认普通文件：不跟随符号链接，不读取目录。错误码不含路径与内容。
 */
export function loadSyntheticPack(filePath: string, approvedSpaceId: string): LoadResult {
  let size: number;
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return { ok: false, code: 'PACK_UNREADABLE' };
    size = stat.size;
  } catch {
    return { ok: false, code: 'PACK_UNREADABLE' };
  }
  if (size > MAX_PACK_BYTES) return { ok: false, code: 'PACK_TOO_LARGE' };
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return { ok: false, code: 'PACK_UNREADABLE' };
  }
  let pack: unknown;
  try {
    pack = JSON.parse(raw);
  } catch {
    return { ok: false, code: 'PACK_INVALID' };
  }
  if (!isPlainObject(pack)) return { ok: false, code: 'PACK_INVALID' };
  if (pack.schema !== PACK_SCHEMA || pack.synthetic !== true) return { ok: false, code: 'NOT_SYNTHETIC' };
  if (pack.spaceId !== approvedSpaceId) return { ok: false, code: 'SPACE_MISMATCH' };
  if (!Array.isArray(pack.records) || pack.records.length === 0 || pack.records.length > MAX_RECORDS) {
    return { ok: false, code: 'PACK_INVALID' };
  }
  const records: RecordView[] = [];
  const seen = new Set<string>();
  for (const item of pack.records) {
    const checked = validateRecord(item);
    if (!checked.ok) return checked;
    const key = recordKey(checked.record.id, checked.record.version);
    if (seen.has(key)) return { ok: false, code: 'AMBIGUOUS_RECORD' };
    seen.add(key);
    records.push(checked.record);
  }
  return { ok: true, store: new MemoryRecordStore(approvedSpaceId, records) };
}
