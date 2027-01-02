/**
 * 绑定目录与空间身份校验。只处理目录、space.json 与 dbm.sqlite 的身份和链接安全，
 * 不读取任何业务记录；init 与 tools/list 均不触碰业务正文。
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { SqliteStore } from './sqliteStore.ts';
import { fileId, hasNoSymlinkComponents, privateDir, privateFile, safeDatabase, withCommitLock } from './files.ts';
export { hasNoSymlinkComponents } from './files.ts';

export const SPACE_SCHEMA = 'dbm-mcp/space@1';
export const ENTERPRISE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const SPACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_SPACE_JSON = 64 * 1024;


export type SpaceMode = 'write' | 'read-only';

export interface SpaceMeta {
  schema: typeof SPACE_SCHEMA;
  spaceId: string;
  enterpriseId: string;
  ownerUid: number;
  instanceId: string;
  mode: SpaceMode;
  authoritative: boolean;
  revocation: number;
  createdAt: string;
  restoredFrom?: {
    backupCreatedAt: string;
    sourceInstanceId: string;
    restoredAt: string;
  };
}

export type SpaceFailure =
  | 'ROOT_NOT_ABSOLUTE'
  | 'ROOT_MISSING'
  | 'ROOT_SYMLINK'
  | 'ROOT_NOT_DIR'
  | 'ROOT_PERMISSION'
  | 'ROOT_NOT_EMPTY'
  | 'SPACE_BUSY'
  | 'SPACE_UNREADABLE'
  | 'SPACE_INVALID'
  | 'SPACE_MISMATCH'
  | 'OWNER_MISMATCH'
  | 'DB_UNREADABLE'
  | 'DB_LINK'
  | 'DB_INVALID';

export type SpaceResult = { ok: true; meta: SpaceMeta; realRoot: string; binding: string } | { ok: false; code: SpaceFailure };

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function validateMeta(raw: unknown): SpaceMeta | null {
  if (!isPlainObject(raw)) return null;
  if (raw.schema !== SPACE_SCHEMA) return null;
  if (typeof raw.spaceId !== 'string' || !SPACE_ID_PATTERN.test(raw.spaceId)) return null;
  if (typeof raw.enterpriseId !== 'string' || !ENTERPRISE_ID_PATTERN.test(raw.enterpriseId)) return null;
  if (typeof raw.ownerUid !== 'number' || !Number.isInteger(raw.ownerUid) || raw.ownerUid < 0) return null;
  if (typeof raw.instanceId !== 'string' || !/^[a-f0-9]{32}$/.test(raw.instanceId)) return null;
  if (raw.mode !== 'write' && raw.mode !== 'read-only') return null;
  if (typeof raw.authoritative !== 'boolean') return null;
  if (typeof raw.revocation !== 'number' || !Number.isSafeInteger(raw.revocation) || raw.revocation < 0) return null;
  if (typeof raw.createdAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(raw.createdAt)) return null;
  const meta: SpaceMeta = {
    schema: SPACE_SCHEMA,
    spaceId: raw.spaceId,
    enterpriseId: raw.enterpriseId,
    ownerUid: raw.ownerUid,
    instanceId: raw.instanceId,
    mode: raw.mode,
    authoritative: raw.authoritative,
    revocation: raw.revocation,
    createdAt: raw.createdAt,
  };
  if (raw.restoredFrom !== undefined) {
    if (!isPlainObject(raw.restoredFrom)) return null;
    if (
      typeof raw.restoredFrom.backupCreatedAt !== 'string' ||
      typeof raw.restoredFrom.sourceInstanceId !== 'string' ||
      typeof raw.restoredFrom.restoredAt !== 'string'
    ) {
      return null;
    }
    meta.restoredFrom = {
      backupCreatedAt: raw.restoredFrom.backupCreatedAt,
      sourceInstanceId: raw.restoredFrom.sourceInstanceId,
      restoredAt: raw.restoredFrom.restoredAt,
    };
  }
  if ((meta.mode === 'write') !== meta.authoritative || (meta.restoredFrom && meta.authoritative)) return null;
  return meta;
}

/** 只读 space.json 与文件身份，不打开数据库、不读业务内容。 */
export function loadSpace(root: string, expectedSpaceId?: string, duringCommit = false): SpaceResult {
  if (typeof root !== 'string' || !path.isAbsolute(root)) return { ok: false, code: 'ROOT_NOT_ABSOLUTE' };
  try {
    if (!hasNoSymlinkComponents(root)) return { ok: false, code: 'ROOT_SYMLINK' };
    if (!privateDir(root)) return { ok: false, code: 'ROOT_PERMISSION' };
    const spaceFile = path.join(root, 'space.json');
    if (!privateFile(spaceFile, MAX_SPACE_JSON)) return { ok: false, code: 'SPACE_UNREADABLE' };
    const meta = validateMeta(JSON.parse(readFileSync(spaceFile, 'utf8')));
    if (!meta) return { ok: false, code: 'SPACE_INVALID' };
    if (expectedSpaceId !== undefined && meta.spaceId !== expectedSpaceId) {
      return { ok: false, code: 'SPACE_MISMATCH' };
    }
    if (meta.ownerUid !== process.getuid?.()) return { ok: false, code: 'OWNER_MISMATCH' };
    if (!safeDatabase(root, duringCommit)) return { ok: false, code: 'DB_LINK' };
    const binding = JSON.stringify([fileId(root), fileId(spaceFile), fileId(path.join(root, 'dbm.sqlite')), meta]);
    return { ok: true, meta, realRoot: root, binding };
  } catch {
    return { ok: false, code: 'SPACE_INVALID' };
  }
}

function atomicWriteJson(file: string, value: unknown): void {
  const tmp = path.join(path.dirname(file), `.space-${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value, null, 2) + '\n', 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, file);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // 忽略清理失败。
    }
    throw error;
  }
}

export type InitResult = { ok: true; meta: SpaceMeta } | { ok: false; code: SpaceFailure | 'PARENT_MISSING' };

/** 本机离线初始化：只创建空目录身份与空库，不写任何业务记录。 */
export function initSpace(root: string, spaceId: string, enterpriseId: string): InitResult {
  if (!path.isAbsolute(root) || path.resolve(root) !== root) return { ok: false, code: 'ROOT_NOT_ABSOLUTE' };
  if (!SPACE_ID_PATTERN.test(spaceId) || !ENTERPRISE_ID_PATTERN.test(enterpriseId)) {
    return { ok: false, code: 'SPACE_INVALID' };
  }
  const parent = path.dirname(root);
  if (!existsSync(parent)) return { ok: false, code: 'PARENT_MISSING' };
  if (!hasNoSymlinkComponents(parent)) return { ok: false, code: 'ROOT_SYMLINK' };
  if (existsSync(root)) {
    let stat;
    try {
      stat = lstatSync(root);
    } catch {
      return { ok: false, code: 'ROOT_MISSING' };
    }
    if (stat.isSymbolicLink()) return { ok: false, code: 'ROOT_SYMLINK' };
    if (!stat.isDirectory()) return { ok: false, code: 'ROOT_NOT_DIR' };
    if (!privateDir(root)) return { ok: false, code: 'ROOT_PERMISSION' };
    if (readdirSync(root).length > 0) return { ok: false, code: 'ROOT_NOT_EMPTY' };
  } else {
    mkdirSync(root, { mode: 0o700 });
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  const meta: SpaceMeta = {
    schema: SPACE_SCHEMA,
    spaceId,
    enterpriseId,
    ownerUid: uid,
    instanceId: randomBytes(16).toString('hex'),
    mode: 'write',
    authoritative: true,
    revocation: 0,
    createdAt: new Date().toISOString(),
  };
  try {
    SqliteStore.createEmpty(root, meta);
  } catch {
    return { ok: false, code: 'DB_INVALID' };
  }
  try {
    writeRestoredMeta(root, meta);
  } catch {
    return { ok: false, code: 'SPACE_UNREADABLE' };
  }
  return { ok: true, meta };
}

/** 独立于 MCP 工具的本机离线撤销：递增 revocation，使所有已发授予失效。 */
export function revokeSpace(root: string): { ok: true; revocation: number } | { ok: false; code: SpaceFailure } {
  // 允许正在写入的实例被及时撤权。此命令只更新元数据，不打开数据库。
  const loaded = loadSpace(root, undefined, true);
  if (!loaded.ok) return loaded;
  try {
    const result = withCommitLock(root, () => {
      const fresh = loadSpace(root, undefined, true);
      if (!fresh.ok) return fresh;
      if (fresh.binding !== loaded.binding) return null;
      const meta: SpaceMeta = { ...fresh.meta, revocation: fresh.meta.revocation + 1 };
      atomicWriteJson(path.join(root, 'space.json'), meta);
      return { ok: true as const, revocation: meta.revocation };
    });
    return result ?? { ok: false, code: 'SPACE_BUSY' };
  } catch {
    return { ok: false, code: 'SPACE_UNREADABLE' };
  }
}

export function writeRestoredMeta(root: string, meta: SpaceMeta): void {
  writeFileSync(path.join(root, 'space.json'), JSON.stringify(meta, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}
