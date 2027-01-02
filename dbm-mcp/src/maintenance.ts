/** 本机离线命令。无 stdin 或环境开关可代替本机确认。 */
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync, constants, copyFileSync, openSync, readFileSync, readSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AuthManager, MacDialogAuthorizer, type Authorizer } from './auth.ts';
import { emptyTargetId, fileId, prepareEmptyTarget, privateDir, privateFile, safeDatabase } from './files.ts';
import { SqliteStore } from './sqliteStore.ts';
import {
  initSpace, loadSpace, revokeSpace, SPACE_SCHEMA, validateMeta, writeRestoredMeta, type SpaceMeta,
} from './space.ts';

const BACKUP_SCHEMA = 'dbm-mcp/backup@1';
const EXPORT_SCHEMA = 'dbm-mcp/export@1';
const FLAGS = {
  init: ['root', 'space-id', 'enterprise-id'],
  revoke: ['root'],
  verify: ['root'],
  backup: ['root', 'out'],
  export: ['root', 'out'],
  restore: ['backup', 'root'],
} as const;
type Command = keyof typeof FLAGS;
type Counts = ReturnType<SqliteStore['counts']>;
type Result = { ok: false; code: string; revoked?: false; message?: string } | { ok: true; counts?: Counts; mode?: string; authoritative?: boolean; revocation?: number };

class Refusal extends Error {}
function fail(code: string): never { throw new Refusal(code); }

function parseArgs(args: string[]) {
  const [name, ...rest] = args;
  if (!Object.hasOwn(FLAGS, name)) fail('USAGE');
  const command = name as Command;
  const expected: readonly string[] = FLAGS[command];
  if (rest.length !== expected.length * 2) fail('USAGE');
  const values = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i].slice(2);
    const value = rest[i + 1];
    if (!rest[i].startsWith('--') || !expected.includes(key) || values.has(key) || !value) fail('USAGE');
    if (['root', 'out', 'backup'].includes(key) && value !== path.resolve(value)) fail('PATH_INVALID');
    values.set(key, value);
  }
  return { command, root: values.get('root')!, out: values.get('out')!, backup: values.get('backup')!,
    enterprise: values.get('enterprise-id')!, space: values.get('space-id')! };
}

function sha256(file: string): string {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(64 * 1024);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    let count;
    while ((count = readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, count));
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

function writeNew(dir: string, name: string, data: unknown) {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n';
  writeFileSync(path.join(dir, name), text, { flag: 'wx', mode: 0o600 });
  return { name, sha256: createHash('sha256').update(text).digest('hex') };
}

function renderMarkdown(meta: SpaceMeta, data: ReturnType<SqliteStore['exportAll']>): string {
  const lines: string[] = [];
  lines.push(`# ${meta.enterpriseId} / ${meta.spaceId} 经营记录`);
  lines.push('');
  lines.push(`- 导出时间：${new Date().toISOString()}`);
  lines.push(`- 当前记录：${data.current.length}`);
  lines.push(`- 历史版本：${data.records.length}`);
  lines.push(`- 关系：${data.relations.length}`);
  lines.push('');
  lines.push('> 本导出只含模型记录与关系，不含授权、会话或运行时状态。');
  lines.push('');
  const byId = new Map<string, typeof data.records>();
  for (const r of data.records) {
    const list = byId.get(r.id) ?? [];
    list.push(r);
    byId.set(r.id, list);
  }
  const current = new Map(data.current.map((c) => [c.id, c.version]));
  for (const [id, versions] of [...byId.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`## ${id}`);
    lines.push('');
    for (const r of versions) {
      const isCurrent = current.get(id) === r.version;
      lines.push(`### 第 ${r.version} 版${isCurrent ? '（当前）' : ''}`);
      lines.push('');
      lines.push(`- 标题：${r.title}`);
      lines.push(`- 类别：${r.category}`);
      lines.push(`- 状态：${r.status}`);
      lines.push(`- 变更：${r.changeKind}`);
      if (r.baseVersion !== null) lines.push(`- 基准版：${r.baseVersion}`);
      lines.push(`- 写入时间：${r.writtenAt}`);
      if (r.evidenceRefs.length > 0) lines.push(`- 外部证据引用：${r.evidenceRefs.join('；')}`);
      if (r.reason) lines.push(`- 理由：${r.reason}`);
      lines.push('');
      lines.push(r.body);
      lines.push('');
    }
    const rels = data.relations.filter((rel) => rel.fromId === id);
    if (rels.length > 0) {
      lines.push('### 关系');
      lines.push('');
      lines.push('| 来源版本 | 方向 | 目标 | 类型 | 说明 |');
      lines.push('| --- | --- | --- | --- | --- |');
      for (const rel of rels) {
        lines.push(`| ${rel.fromVersion} | → | ${rel.toId}@${rel.toVersion} | ${rel.kind} | ${rel.note ?? ''} |`);
      }
      lines.push('');
    }
  }
  return lines.join('\n');
}

/** 授权前只核对备份清单和文件身份，不读库内容。 */
function readManifest(dir: string) {
  const file = path.join(dir, 'backup.json');
  if (!safeDatabase(dir) || !privateFile(file, 64 * 1024)) fail('BACKUP_INVALID');
  const raw = readFileSync(file, 'utf8');
  const data = JSON.parse(raw);
  const meta = validateMeta({
    schema: SPACE_SCHEMA, spaceId: data.spaceId, enterpriseId: data.enterpriseId,
    instanceId: data.sourceInstanceId, ownerUid: process.getuid?.(), createdAt: data.createdAt,
    mode: data.sourceMode, authoritative: data.sourceMode === 'write', revocation: 0,
  });
  if (!meta || data.schema !== BACKUP_SCHEMA || data.containsAuthorization !== false
    || !Array.isArray(data.files) || data.files.length !== 1 || data.files[0].name !== 'dbm.sqlite'
    || !/^[a-f0-9]{64}$/.test(data.files[0].sha256) || !data.counts
    || !['versions', 'records', 'relations'].every(k => Number.isSafeInteger(data.counts[k]) && data.counts[k] >= 0)
    || new Date(meta.createdAt).toISOString() !== meta.createdAt) fail('BACKUP_INVALID');
  const db = path.join(dir, 'dbm.sqlite');
  return { meta, db, digest: data.files[0].sha256 as string, counts: data.counts as Counts,
    binding: JSON.stringify([fileId(dir), fileId(file), fileId(db), raw]) };
}

function verifiedCounts(dir: string, meta: SpaceMeta, expected: Counts): Counts {
  const store = new SqliteStore(dir, { readOnly: true, meta });
  try {
    store.verify();
    const counts = store.counts();
    if (counts.records !== expected.records || counts.versions !== expected.versions
      || counts.relations !== expected.relations) fail('COUNT_MISMATCH');
    return counts;
  } finally {
    store.close();
  }
}

function disjoint(source: string, destination: string) {
  if (source === destination || destination.startsWith(source + path.sep)
    || source.startsWith(destination + path.sep)) fail('OUT_INVALID');
}

async function execute(args: string[], auth: AuthManager): Promise<Result> {
  const { command, root, out, backup, space, enterprise } = parseArgs(args);
  if (command === 'init') {
    const result = initSpace(root, space, enterprise);
    return result.ok ? { ok: true, mode: result.meta.mode, authoritative: result.meta.authoritative } : result;
  }
  if (command === 'revoke') {
    const result = revokeSpace(root);
    if (!result.ok && result.code === 'SPACE_BUSY') {
      return { ...result, revoked: false, message: '本次撤权未生效。核实在途提交或撤权结束后重试。占用持续时请停服保全现场，不要删除锁。' };
    }
    return result;
  }

  const source = command === 'restore' ? readManifest(backup) : loadSpace(root);
  if ('ok' in source && !source.ok) return source;
  const { meta, binding } = source;
  const dest = command === 'restore' ? root : out;
  let target = '';
  if (command !== 'verify') {
    disjoint(command === 'restore' ? backup : root, dest);
    try { target = emptyTargetId(dest); } catch { fail('OUT_INVALID'); }
  }
  const reload = () => {
    const value = command === 'restore' ? readManifest(backup) : loadSpace(root);
    if ('ok' in value && !value.ok) return null;
    return value.binding === binding ? value.meta : null;
  };
  // 导出、备份、恢复涉及向新位置写入整库，必须明确选择允许维护。
  const decision = await auth.authorize(command === 'verify' ? 'read' : 'write', meta, reload, command);
  if (!decision.ok) fail('FORBIDDEN');
  const { grant } = decision;
  let destinationId: string | undefined;
  const check = () => {
    const fresh = reload();
    if (!fresh || !auth.assert(grant, fresh)) fail('FORBIDDEN');
    if (destinationId && (!privateDir(dest) || fileId(dest) !== destinationId)) fail('OUT_INVALID');
  };
  const prepare = () => {
    check();
    prepareEmptyTarget(dest, target);
    destinationId = fileId(dest);
    check();
  };
  check();
  if ('digest' in source) {
    if (sha256(source.db) !== source.digest) fail('BACKUP_HASH_MISMATCH');
    check();
    verifiedCounts(backup, meta, source.counts);
    const restored: SpaceMeta = {
      ...meta, instanceId: randomBytes(16).toString('hex'), mode: 'read-only', authoritative: false,
      restoredFrom: {
        backupCreatedAt: meta.createdAt, sourceInstanceId: meta.instanceId, restoredAt: new Date().toISOString(),
      },
    };
    prepare();
    const file = path.join(root, 'dbm.sqlite');
    copyFileSync(source.db, file, constants.COPYFILE_EXCL);
    check();
    if (!safeDatabase(root) || sha256(file) !== source.digest) fail('RESTORE_VERIFY_FAILED');
    check();
    SqliteStore.markRestored(root, meta, restored);
    const counts = verifiedCounts(root, restored, source.counts);
    check();
    writeRestoredMeta(root, restored);
    if (!loadSpace(root, meta.spaceId).ok) fail('RESTORE_VERIFY_FAILED');
    check();
    return { ok: true, counts, mode: restored.mode, authoritative: false };
  }

  const store = new SqliteStore(root, { readOnly: true, meta });
  try {
    check();
    store.verify();
    const counts = store.counts();
    check();
    if (command === 'verify') return { ok: true, counts, mode: meta.mode, authoritative: meta.authoritative };
    if (command === 'export') {
      const data = store.exportAll();
      const json = { schema: EXPORT_SCHEMA, spaceId: meta.spaceId, enterpriseId: meta.enterpriseId,
        exportedAt: new Date().toISOString(), counts, ...data };
      const markdown = renderMarkdown(meta, data);
      prepare();
      const md = writeNew(out, 'records.md', markdown);
      check();
      const records = writeNew(out, 'records.json', json);
      check();
      writeNew(out, 'manifest.json', { schema: EXPORT_SCHEMA, files: [md, records] });
    } else {
      prepare();
      const file = path.join(out, 'dbm.sqlite');
      store.vacuumInto(file);
      check();
      verifiedCounts(out, meta, counts);
      const digest = sha256(file);
      check();
      writeNew(out, 'backup.json', {
        schema: BACKUP_SCHEMA, spaceId: meta.spaceId, enterpriseId: meta.enterpriseId,
        sourceInstanceId: meta.instanceId, sourceMode: meta.mode, createdAt: new Date().toISOString(),
        counts, containsAuthorization: false, files: [{ name: 'dbm.sqlite', sha256: digest }],
      });
    }
    check();
    return { ok: true, counts };
  } finally {
    store.close();
  }
}

export async function runMaintenance(args: string[], deps: { authorizer?: Authorizer; now?: () => number } = {}): Promise<Result> {
  try {
    return await execute(args, new AuthManager({ authorizer: deps.authorizer ?? new MacDialogAuthorizer(), now: deps.now }));
  } catch (error) {
    return { ok: false, code: error instanceof Refusal ? error.message : 'MAINTENANCE_FAILED' };
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await runMaintenance(process.argv.slice(2));
  process.stdout.write(JSON.stringify(result) + '\n');
  if (!result.ok) process.exitCode = 2;
}
