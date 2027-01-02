/**
 * 单用户、单企业、单权威副本的 SQLite 存储。
 * 版本按 (id, version) 精确保存；关系绑定到来源版本；请求去重与版本冲突在同一事务内裁决。
 */
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, openSync, readSync, writeFileSync } from 'node:fs';
import { privateDir, safeDatabase, withCommitLock } from './files.ts';
import { loadSpace, type SpaceMeta } from './space.ts';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const CHANGE_KINDS = ['create', 'revise', 'limit', 'invalidate', 'add_evidence'] as const;
export const RELATION_KINDS = ['reference', 'adopted', 'supports', 'rebuts'] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];
export type RelationKind = (typeof RELATION_KINDS)[number];

export const CATEGORIES = ['业务认知', '影响机制', '决策模型', '计算', '证据', '具体事项'] as const;
export const STATUSES = ['可采用', '限制使用', '已失效', '已采用', '可复核'] as const;
export type Category = (typeof CATEGORIES)[number];
export type Status = (typeof STATUSES)[number];

export interface RelationInput {
  id: string;
  version: number;
  kind: RelationKind;
  note?: string;
}

export interface SaveInput {
  requestId: string;
  op: ChangeKind;
  id?: string;
  baseVersion?: number;
  title?: string;
  category?: string;
  status?: string;
  body?: string;
  reason?: string;
  evidenceRefs?: string[];
  relations?: RelationInput[];
}

export type SaveFailure =
  | 'DB_BUSY'
  | 'RELATION_CONFLICT'
  | 'VERSION_LIMIT'
  | 'ID_EXISTS'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'REQUEST_ID_CONFLICT'
  | 'RELATION_TARGET_NOT_FOUND'
  | 'READ_ONLY';

export type SaveResult =
  | { ok: true; id: string; version: number; replayed: boolean; writtenAt: string }
  | { ok: false; code: SaveFailure; currentVersion?: number };

export interface RecordRow {
  id: string;
  version: number;
  title: string;
  category: string;
  status: string;
  body: string;
  changeKind: ChangeKind;
  reason: string | null;
  baseVersion: number | null;
  evidenceRefs: string[];
  requestId: string;
  writtenAt: string;
}

export interface RelationRow {
  fromId: string;
  fromVersion: number;
  toId: string;
  toVersion: number;
  kind: RelationKind;
  note: string | null;
}

export interface SearchInput {
  query: string;
  category?: string;
  status?: string;
  limit?: number;
}

const SCHEMA_VERSION = '2';

function identity(meta: SpaceMeta): string {
  return JSON.stringify([meta.enterpriseId, meta.spaceId, meta.instanceId, meta.mode]);
}

export class DatabaseMismatch extends Error {}

/** 不允许 SQLite 在打开 WAL 库时自行创建共享内存或日志。 */
function openVerified(root: string, meta: SpaceMeta, readOnly: boolean): DatabaseSync {
  if (!safeDatabase(root)) throw new DatabaseMismatch();
  const file = path.join(root, 'dbm.sqlite');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const header = Buffer.alloc(20);
    if (readSync(fd, header, 0, 20, 0) !== 20 || header[18] !== 1 || header[19] !== 1) {
      throw new DatabaseMismatch();
    }
  } finally {
    closeSync(fd);
  }
  const db = new DatabaseSync(file, { readOnly });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY');
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('trigger','view')").get()) throw new DatabaseMismatch();
    const get = db.prepare('SELECT value FROM meta WHERE key=?');
    if (get.get('schemaVersion')?.value !== SCHEMA_VERSION || get.get('identity')?.value !== identity(meta)) {
      throw new DatabaseMismatch();
    }
    if (!readOnly) db.exec('PRAGMA busy_timeout=0; PRAGMA synchronous=FULL');
    return db;
  } catch {
    db.close();
    throw new DatabaseMismatch();
  }
}

function rowToRecord(row: any): RecordRow {
  return {
    id: row.id,
    version: row.version,
    title: row.title,
    category: row.category,
    status: row.status,
    body: row.body,
    changeKind: row.change_kind,
    reason: row.reason,
    baseVersion: row.base_version,
    evidenceRefs: JSON.parse(row.evidence_refs),
    requestId: row.request_id,
    writtenAt: row.written_at,
  };
}

function rowToRelation(row: any): RelationRow {
  return {
    fromId: row.from_id,
    fromVersion: row.from_version,
    toId: row.to_id,
    toVersion: row.to_version,
    kind: row.kind,
    note: row.note,
  };
}

/** 稳定序列化，只用于请求指纹；不包含 requestId 本身。 */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return '{' + Object.keys(obj).sort().map((k) => JSON.stringify(k) + ':' + canonical(obj[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function requestHash(input: SaveInput): string {
  const { requestId: _ignored, ...rest } = input;
  return createHash('sha256').update(canonical(rest)).digest('hex');
}

export class SqliteStore {
  private readonly db: DatabaseSync;
  readonly readOnly: boolean;
  private readonly root: string;
  private readonly writeBinding?: string;
  private readonly grantValid?: () => boolean;

  constructor(root: string, options: { readOnly?: boolean; meta?: SpaceMeta; grantValid?: () => boolean } = {}) {
    this.root = root;
    this.grantValid = options.grantValid;
    this.readOnly = options.readOnly !== false;
    let meta = options.meta;
    if (!meta || !this.readOnly) {
      const loaded = loadSpace(root);
      if (!loaded.ok || (meta && JSON.stringify(meta) !== JSON.stringify(loaded.meta))) throw new DatabaseMismatch();
      meta = loaded.meta;
      this.writeBinding = loaded.binding;
    }
    if (!this.readOnly && (meta.mode !== 'write' || !meta.authoritative)) throw new DatabaseMismatch();
    this.db = openVerified(root, meta, this.readOnly);
  }

  /** 仅用于已排他创建的恢复副本，原库及备份保持不变。 */
  static markRestored(root: string, source: SpaceMeta, restored: SpaceMeta): void {
    if (restored.authoritative || restored.mode !== 'read-only' || restored.instanceId === source.instanceId) {
      throw new DatabaseMismatch();
    }
    const db = openVerified(root, source, false);
    try {
      db.prepare("UPDATE meta SET value=? WHERE key='identity'").run(identity(restored));
    } finally {
      db.close();
    }
  }

  /** 仅由本机离线 init 调用；创建空库与结构，不写任何业务记录。 */
  static createEmpty(root: string, meta: SpaceMeta): void {
    const file = path.join(root, 'dbm.sqlite');
    if (!privateDir(root)) throw new DatabaseMismatch();
    writeFileSync(file, '', { mode: 0o600, flag: 'wx' });
    if (!safeDatabase(root)) throw new DatabaseMismatch();
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA journal_mode=DELETE');
      db.exec('PRAGMA synchronous=FULL');
      db.exec(`
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS records (
          id TEXT NOT NULL,
          version INTEGER NOT NULL,
          title TEXT NOT NULL,
          category TEXT NOT NULL,
          status TEXT NOT NULL,
          body TEXT NOT NULL,
          change_kind TEXT NOT NULL,
          reason TEXT,
          base_version INTEGER,
          evidence_refs TEXT NOT NULL DEFAULT '[]',
          request_id TEXT NOT NULL,
          written_at TEXT NOT NULL,
          PRIMARY KEY (id, version)
        );
        CREATE TABLE IF NOT EXISTS current (
          id TEXT PRIMARY KEY,
          version INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS relations (
          from_id TEXT NOT NULL,
          from_version INTEGER NOT NULL,
          to_id TEXT NOT NULL,
          to_version INTEGER NOT NULL,
          kind TEXT NOT NULL,
          note TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (from_id, from_version, to_id, to_version, kind)
        );
        CREATE TABLE IF NOT EXISTS requests (
          request_id TEXT PRIMARY KEY,
          request_hash TEXT NOT NULL,
          result_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_relations_to ON relations(to_id, to_version);
        CREATE INDEX IF NOT EXISTS idx_records_id ON records(id, version);
      `);
      const put = db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)');
      put.run('schemaVersion', SCHEMA_VERSION);
      put.run('identity', identity(meta));
    } finally {
      db.close();
    }
  }

  close(): void {
    this.db.close();
  }

  /** 检查 SQLite 结构，以及业务层完整性，拒绝断链、丢版和残缺的幂等记录。 */
  verify(): void {
    if (this.db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') throw new DatabaseMismatch();
    const bad = this.db.prepare(`
      SELECT 1 FROM relations e
        LEFT JOIN records a ON a.id=e.from_id AND a.version=e.from_version
        LEFT JOIN records b ON b.id=e.to_id AND b.version=e.to_version
        WHERE a.id IS NULL OR b.id IS NULL
      UNION ALL SELECT 1 FROM records r
        LEFT JOIN current c ON c.id=r.id
        LEFT JOIN requests q ON q.request_id=r.request_id
        WHERE c.id IS NULL OR q.request_id IS NULL OR r.version>c.version
          OR r.version < 1 OR r.version > 1000000 OR NOT json_valid(r.evidence_refs)
          OR json_extract(q.result_json, '$.id') IS NOT r.id
          OR json_extract(q.result_json, '$.version') IS NOT r.version
          OR json_extract(q.result_json, '$.writtenAt') IS NOT r.written_at
          OR r.base_version IS NOT (CASE WHEN r.version>1 THEN r.version-1 ELSE NULL END)
      UNION ALL SELECT 1 FROM current c LEFT JOIN records r ON r.id=c.id
        GROUP BY c.id HAVING count(r.id)<>c.version OR max(r.version) IS NOT c.version
      UNION ALL SELECT 1 FROM requests q LEFT JOIN records r ON r.request_id=q.request_id
        WHERE r.id IS NULL
      LIMIT 1`).get();
    if (bad) throw new DatabaseMismatch();
  }

  counts(): { records: number; versions: number; relations: number } {
    const one = this.db.prepare('SELECT COUNT(*) AS n FROM current').get() as any;
    const two = this.db.prepare('SELECT COUNT(*) AS n FROM records').get() as any;
    const three = this.db.prepare('SELECT COUNT(*) AS n FROM relations').get() as any;
    return { records: Number(one.n), versions: Number(two.n), relations: Number(three.n) };
  }

  currentVersion(id: string): number | undefined {
    const row = this.db.prepare('SELECT version FROM current WHERE id = ?').get(id) as any;
    return row ? Number(row.version) : undefined;
  }

  read(id: string, version?: number):
    | { ok: true; record: RecordRow; isCurrent: boolean; currentVersion: number; relations: RelationRow[] }
    | { ok: false; code: 'NOT_FOUND' | 'VERSION_NOT_FOUND' } {
    const currentVersion = this.currentVersion(id);
    if (currentVersion === undefined) return { ok: false, code: 'NOT_FOUND' };
    const target = version ?? currentVersion;
    const row = this.db.prepare('SELECT * FROM records WHERE id = ? AND version = ?').get(id, target) as any;
    if (!row) return { ok: false, code: 'VERSION_NOT_FOUND' };
    const relations = this.db
      .prepare('SELECT * FROM relations WHERE from_id = ? AND from_version = ? ORDER BY kind, to_id, to_version')
      .all(id, target)
      .map(rowToRelation);
    return { ok: true, record: rowToRecord(row), isCurrent: target === currentVersion, currentVersion, relations };
  }

  search(input: SearchInput): {
    items: Array<{
      id: string;
      version: number;
      title: string;
      category: string;
      status: string;
      summary: string;
      matchFields: string[];
      isRestricted: boolean;
    }>;
    total: number;
    truncated: boolean;
  } {
    const q = input.query.toLowerCase();
    const category = input.category ?? null;
    const status = input.status ?? null;
    const limit = input.limit ?? 20;
    const where = `
      FROM records r
      JOIN current c ON c.id = r.id AND c.version = r.version
      WHERE (
        instr(lower(r.title), ?) > 0 OR
        instr(lower(r.body), ?) > 0 OR
        instr(lower(r.category), ?) > 0 OR
        instr(lower(r.status), ?) > 0
      ) AND (? IS NULL OR r.category = ?) AND (? IS NULL OR r.status = ?)`;
    const params = [q, q, q, q, category, category, status, status];
    const totalRow = this.db.prepare(`SELECT COUNT(*) AS n ${where}`).get(...params) as any;
    const rows = this.db
      .prepare(`SELECT r.* ${where} ORDER BY r.id LIMIT ?`)
      .all(...params, limit) as any[];
    const items = rows.map((row) => {
      const r = rowToRecord(row);
      const matchFields: string[] = [];
      if (r.title.toLowerCase().includes(q)) matchFields.push('title');
      if (r.body.toLowerCase().includes(q)) matchFields.push('body');
      if (r.category.toLowerCase().includes(q)) matchFields.push('category');
      if (r.status.toLowerCase().includes(q)) matchFields.push('status');
      return {
        id: r.id,
        version: r.version,
        title: r.title,
        category: r.category,
        status: r.status,
        summary: r.body.length > 160 ? r.body.slice(0, 160) + '…' : r.body,
        matchFields,
        isRestricted: r.status === '限制使用' || r.status === '已失效',
      };
    });
    return { items, total: Number(totalRow.n), truncated: Number(totalRow.n) > limit };
  }

  relations(
    id: string,
    version?: number,
  ):
    | {
        ok: true;
        id: string;
        version: number;
        isCurrent: boolean;
        currentVersion: number;
        outgoing: Array<RelationRow & { targetExists: boolean; targetIsCurrent: boolean }>;
        incoming: Array<RelationRow & { sourceExists: boolean; sourceIsCurrent: boolean }>;
      }
    | { ok: false; code: 'NOT_FOUND' | 'VERSION_NOT_FOUND' } {
    const currentVersion = this.currentVersion(id);
    if (currentVersion === undefined) return { ok: false, code: 'NOT_FOUND' };
    const target = version ?? currentVersion;
    const exists = this.db.prepare('SELECT 1 FROM records WHERE id = ? AND version = ?').get(id, target);
    if (!exists) return { ok: false, code: 'VERSION_NOT_FOUND' };
    const outgoingRows = this.db
      .prepare('SELECT * FROM relations WHERE from_id = ? AND from_version = ? ORDER BY kind, to_id, to_version')
      .all(id, target) as any[];
    const incomingRows = this.db
      .prepare('SELECT * FROM relations WHERE to_id = ? AND to_version = ? ORDER BY kind, from_id, from_version')
      .all(id, target) as any[];
    const existsStmt = this.db.prepare('SELECT 1 FROM records WHERE id = ? AND version = ?');
    const currentStmt = this.db.prepare('SELECT version FROM current WHERE id = ?');
    const outgoing = outgoingRows.map((row) => {
      const rel = rowToRelation(row);
      const targetExists = Boolean(existsStmt.get(rel.toId, rel.toVersion));
      const cur = currentStmt.get(rel.toId) as any;
      return {
        ...rel,
        targetExists,
        targetIsCurrent: Boolean(targetExists && cur && Number(cur.version) === rel.toVersion),
      };
    });
    const incoming = incomingRows.map((row) => {
      const rel = rowToRelation(row);
      const sourceExists = Boolean(existsStmt.get(rel.fromId, rel.fromVersion));
      const cur = currentStmt.get(rel.fromId) as any;
      return {
        ...rel,
        sourceExists,
        sourceIsCurrent: Boolean(sourceExists && cur && Number(cur.version) === rel.fromVersion),
      };
    });
    return {
      ok: true,
      id,
      version: target,
      isCurrent: target === currentVersion,
      currentVersion,
      outgoing,
      incoming,
    };
  }

  save(
    input: SaveInput,
    now: () => string = () => new Date().toISOString(),
    beforeCommit?: () => void,
    beforeWrite?: () => void,
  ): SaveResult {
    if (this.readOnly) return { ok: false, code: 'READ_ONLY' };
    const hash = requestHash(input);
    // DELETE 模式下从开始即独占，读锁冲突立即拒绝，禁止提交时再等待读者。
    try {
      this.db.exec('BEGIN EXCLUSIVE');
    } catch (error) {
      const code = (error as { errcode?: number }).errcode;
      if (code === 5 || code === 6) return { ok: false, code: 'DB_BUSY' };
      throw error;
    }
    try {
      const prior = this.db.prepare('SELECT request_hash, result_json FROM requests WHERE request_id = ?').get(input.requestId) as any;
      if (prior) {
        this.db.exec('ROLLBACK');
        if (prior.request_hash !== hash) return { ok: false, code: 'REQUEST_ID_CONFLICT' };
        const saved = JSON.parse(prior.result_json);
        return { ok: true, id: saved.id, version: saved.version, replayed: true, writtenAt: saved.writtenAt };
      }

      let id = input.id;
      let version = 1;
      let title = input.title ?? '';
      let category = input.category ?? '';
      let status = input.status ?? '可采用';
      let body = input.body ?? '';
      let reason: string | null = input.reason ?? null;
      let baseVersion: number | null = null;
      let relations: RelationInput[] = [];
      let evidenceRefs = input.evidenceRefs ?? [];

      if (input.op === 'create') {
        if (id === undefined) {
          do {
            id = 'R' + randomBytes(4).toString('hex');
          } while (this.currentVersion(id) !== undefined);
        }
        if (this.currentVersion(id) !== undefined) {
          this.db.exec('ROLLBACK');
          return { ok: false, code: 'ID_EXISTS', currentVersion: this.currentVersion(id) };
        }
        relations = input.relations ?? [];
      } else {
        if (id === undefined) {
          this.db.exec('ROLLBACK');
          return { ok: false, code: 'NOT_FOUND' };
        }
        const currentVersion = this.currentVersion(id);
        if (currentVersion === undefined) {
          this.db.exec('ROLLBACK');
          return { ok: false, code: 'NOT_FOUND' };
        }
        if (input.baseVersion !== currentVersion) {
          this.db.exec('ROLLBACK');
          return { ok: false, code: 'VERSION_CONFLICT', currentVersion };
        }
        const current = this.db.prepare('SELECT * FROM records WHERE id = ? AND version = ?').get(id, currentVersion) as any;
        if (currentVersion >= 1_000_000) {
          this.db.exec('ROLLBACK');
          return { ok: false, code: 'VERSION_LIMIT' };
        }
        const previousRefs: string[] = JSON.parse(current.evidence_refs);
        evidenceRefs = input.op === 'add_evidence'
          ? [...new Set([...previousRefs, ...evidenceRefs])]
          : input.evidenceRefs ?? previousRefs;
        version = currentVersion + 1;
        baseVersion = currentVersion;
        title = input.title ?? current.title;
        category = input.category ?? current.category;
        status = input.status ?? current.status;
        body = input.body ?? current.body;
        reason = input.reason ?? null;
        const inherited = this.db
          .prepare('SELECT * FROM relations WHERE from_id = ? AND from_version = ?')
          .all(id, currentVersion) as any[];
        relations = inherited.map((r) => ({
          id: r.to_id,
          version: Number(r.to_version),
          kind: r.kind,
          note: r.note,
        }));
        if (input.op === 'limit') status = '限制使用';
        if (input.op === 'invalidate') status = '已失效';
        relations.push(...(input.relations ?? []));
      }

      const writtenAt = now();
      const targetStmt = this.db.prepare('SELECT 1 FROM records WHERE id = ? AND version = ?');
      const unique = new Map<string, RelationInput>();
      for (const rel of relations) {
        const key = JSON.stringify([rel.id, rel.version, rel.kind]);
        const existing = unique.get(key);
        if (existing && (existing.note ?? null) !== (rel.note ?? null)) {
          this.db.exec('ROLLBACK');
          return { ok: false, code: 'RELATION_CONFLICT' };
        }
        unique.set(key, rel);
        if (!targetStmt.get(rel.id, rel.version)) {
          this.db.exec('ROLLBACK');
          return { ok: false, code: 'RELATION_TARGET_NOT_FOUND' };
        }
      }

      beforeWrite?.();
      this.db
        .prepare(
          `INSERT INTO records
            (id, version, title, category, status, body, change_kind, reason, base_version, evidence_refs, request_id, written_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id as string,
          version,
          title,
          category,
          status,
          body,
          input.op,
          reason,
          baseVersion,
          JSON.stringify(evidenceRefs),
          input.requestId,
          writtenAt,
        );
      const insertRel = this.db.prepare(
        'INSERT INTO relations(from_id, from_version, to_id, to_version, kind, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      for (const rel of unique.values()) {
        insertRel.run(id as string, version, rel.id, rel.version, rel.kind, rel.note ?? null, writtenAt);
      }
      this.db
        .prepare('INSERT INTO current(id, version) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET version = excluded.version')
        .run(id as string, version);
      const result = { id, version, writtenAt };
      this.db
        .prepare('INSERT INTO requests(request_id, request_hash, result_json, created_at) VALUES (?, ?, ?, ?)')
        .run(input.requestId, hash, JSON.stringify(result), writtenAt);
      beforeCommit?.();
      // 外部撤权与最后一次核权和实际 COMMIT 严格互斥。此前撤权会改变绑定。
      const committed = withCommitLock(this.root, () => {
        const fresh = loadSpace(this.root, undefined, true);
        if (!fresh.ok || fresh.binding !== this.writeBinding || (this.grantValid && !this.grantValid())) {
          throw new DatabaseMismatch();
        }
        this.db.exec('COMMIT');
        return true;
      });
      if (!committed) {
        this.db.exec('ROLLBACK');
        return { ok: false, code: 'DB_BUSY' };
      }
      return { ok: true, id: id as string, version, replayed: false, writtenAt };
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // 事务可能已结束。
      }
      throw error;
    }
  }

  exportAll(): { records: RecordRow[]; relations: RelationRow[]; current: Array<{ id: string; version: number }> } {
    const records = (this.db.prepare('SELECT * FROM records ORDER BY id, version').all() as any[]).map(rowToRecord);
    const relations = (this.db
      .prepare('SELECT * FROM relations ORDER BY from_id, from_version, kind, to_id, to_version')
      .all() as any[]).map(rowToRelation);
    const current = (this.db.prepare('SELECT id, version FROM current ORDER BY id').all() as any[]).map((r) => ({
      id: r.id,
      version: Number(r.version),
    }));
    return { records, relations, current };
  }

  /** 一致备份：VACUUM INTO 生成目标快照，不复制授权或运行时状态。 */
  vacuumInto(target: string): void {
    const dir = path.dirname(target);
    if (path.basename(target) !== 'dbm.sqlite' || !privateDir(dir)) throw new DatabaseMismatch();
    writeFileSync(target, '', { flag: 'wx', mode: 0o600 });
    if (!safeDatabase(dir)) throw new DatabaseMismatch();
    this.db.prepare('VACUUM INTO ?').run(target);
  }
}
