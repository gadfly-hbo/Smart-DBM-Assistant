/** 全部输入均为合成数据。替身只在测试中注入，绝不触发系统对话。 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync, linkSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync,
  symlinkSync, writeFileSync, mkdirSync, unlinkSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AuthManager, type ConfirmRequest, type ConfirmResult } from '../src/auth.ts';
import { createDbmHost, parseFormalBinding } from '../src/formal.ts';
import { initSpace, loadSpace, revokeSpace } from '../src/space.ts';
import { SqliteStore } from '../src/sqliteStore.ts';
import { dispatch, type Session } from '../src/rpc.ts';
import { runMaintenance } from '../src/maintenance.ts';
import { createHash } from 'node:crypto';

const spaceId = 'synthetic-v2';
const enterpriseId = 'qa-dbm';
const create = { op: 'create', requestId: 'once', id: 'A1', title: '合成依据', body: 'SYN_RAW',
  category: '证据', evidenceRefs: ['仅引用'] };
const fixture = (t: TestContext) => {
  const dir = mkdtempSync(path.join(import.meta.dirname, '.formal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'root');
  const opened = initSpace(root, spaceId, enterpriseId);
  assert.ok(opened.ok);
  const env = { DBM_MCP_ROOT: root, DBM_MCP_SPACE_ID: spaceId };
  const db = path.join(root, 'dbm.sqlite');
  const prompts: ConfirmRequest[] = [];
  const receipts: string[] = [];
  t.mock.method(process.stderr, 'write', (chunk: string) => { receipts.push(chunk); return true; });
  let seq = 0;
  const host = (answer: (req: ConfirmRequest) => ConfirmResult = req => req.action, now = () => Date.now()) => {
    const controller = createDbmHost(env, { authorizer: { async confirm(req) {
      prompts.push(req);
      return answer(req);
    } }, now });
    t.after(() => controller.close());
    const session: Session = { initialized: false };
    return async (name: string, args: unknown) => {
      if (!session.initialized) await dispatch({ jsonrpc: '2.0', id: ++seq, method: 'initialize' }, session, controller.host);
      const response = await dispatch({ jsonrpc: '2.0', id: ++seq, method: 'tools/call',
        params: { name, arguments: args } }, session, controller.host);
      assert.ok(!response?.error);
      const result = response?.result as { content: { text: string }[]; isError: boolean };
      const data = JSON.parse(result.content[0].text);
      assert.equal(result.isError, Boolean(data.error));
      return data;
    };
  };
  const maintain = (args: string[], answer: (req: ConfirmRequest) => ConfirmResult = req => req.action) =>
    runMaintenance(args, { authorizer: { async confirm(req) { prompts.push(req); return answer(req); } } });
  return { dir, root, db, env, host, meta: opened.meta, prompts, receipts, maintain };
};

test('授权从显示时起算，45 秒后确认不会延长期限，逾期拒绝', async t => {
  const { meta } = fixture(t);
  let time = Date.now();
  let deadline = 0;
  const auth = new AuthManager({ now: () => time, authorizer: { async confirm(req) {
    deadline = Date.parse(req.deadline);
    time += 45_000;
    return req.action;
  } } });
  const result = await auth.authorize('write', meta, () => meta);
  assert.ok(result.ok);
  assert.equal(result.grant.expiresAt, deadline);
  time = deadline;
  assert.equal(auth.assert(result.grant, meta), false);
});

test('生产入口拒绝可伪造的会话与授权环境', t => {
  const { env } = fixture(t);
  for (const key of ['DBM_MCP_SESSION_ID', 'DBM_MCP_GRANT', 'DBM_MCP_TEST']) {
    assert.equal(parseFormalBinding({ ...env, [key]: 'qa' }), null);
  }
});

test('绑定后同名换根不访问新企业', async t => {
  const { root, host, prompts } = fixture(t);
  const call = host();
  renameSync(root, root + '-old');
  assert.ok(initSpace(root, spaceId, 'another').ok);
  assert.equal((await call('dbm_save', create)).error?.code, 'FORBIDDEN');
  assert.equal(prompts.length, 0);
});

test('授权期间原位换库不写异企，且启动后不能跨库读', async t => {
  const { dir, db, host } = fixture(t);
  const other = path.join(dir, 'other');
  assert.ok(initSpace(other, spaceId, 'another').ok);
  const call = host(req => {
    copyFileSync(path.join(other, 'dbm.sqlite'), db);
    return req.action;
  });
  assert.equal((await call('dbm_save', create)).error?.code, 'FORBIDDEN');
  const raw = new DatabaseSync(db, { readOnly: true });
  assert.equal(raw.prepare('SELECT count(*) n FROM records').get()?.n, 0);
  raw.close();
});

test('拒绝 SQLite 伴随文件，包括断链和硬链接', t => {
  const { db, root } = fixture(t);
  for (const suffix of ['-journal', '-shm', '-wal']) {
    symlinkSync(db + '.missing', db + suffix);
    assert.equal(loadSpace(root).ok, false);
    unlinkSync(db + suffix);
    linkSync(path.join(root, 'space.json'), db + suffix);
    assert.equal(loadSpace(root).ok, false);
    unlinkSync(db + suffix);
  }
});

test('限用、失效和修订继承证据，补证不能暗改正文', async t => {
  const { host } = fixture(t);
  const call = host();
  assert.equal((await call('dbm_save', create)).version, 1);
  const change = { requestId: 'limit1', id: create.id, op: 'limit', baseVersion: 1, reason: '适用期变更' };
  assert.equal((await call('dbm_save', change)).version, 2);
  const limited = await call('dbm_read', { id: create.id });
  assert.deepEqual(limited.evidenceRefs, create.evidenceRefs);
  const supplement = { ...change, requestId: 'extra1', op: 'add_evidence', baseVersion: 2,
    relations: [{ id: create.id, version: 1, kind: 'supports' }] };
  assert.equal((await call('dbm_save', { ...supplement, body: '暗改' })).error?.code, 'INVALID_ARGUMENTS');
});

test('拒绝、取消、只读、超时、异常与确认中撤权均不得写入', async t => {
  const { host, root, db } = fixture(t);
  const original = readFileSync(db);
  for (const result of ['denied', 'cancelled', 'read', 'timeout', 'error'] as const) {
    const call = host(() => result);
    assert.equal((await call('dbm_save', create)).error?.code, 'FORBIDDEN');
  }
  const revoked = host(req => { assert.ok(revokeSpace(root).ok); return req.action; });
  assert.equal((await revoked('dbm_save', create)).error?.code, 'FORBIDDEN');
  const late = host(req => { now = Date.parse(req.deadline); return req.action; }, () => now);
  let now = Date.now();
  assert.equal((await late('dbm_save', create)).error?.code, 'FORBIDDEN');
  assert.ok(readFileSync(db).equals(original));
});

test('维护命令 init 可安全创建新目录，失败只报状态', t => {
  const { dir } = fixture(t);
  const cmd = (...args: string[]) => spawnSync(process.execPath, ['src/maintenance.ts', ...args], {
    cwd: path.dirname(import.meta.dirname), env: {}, encoding: 'utf8' });
  const root = path.join(dir, 'newroot');
  const params = ['init', '--root', root, '--space-id', spaceId, '--enterprise-id', enterpriseId];
  const result = cmd(...params);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.ok(JSON.parse(result.stdout).ok);
  assert.ok(loadSpace(root).ok);
  const second = cmd(...params);
  assert.equal(second.status, 2);
  assert.ok(!second.stdout.includes(root));
  assert.equal(second.stderr, '');
});

test('使用只读源库创建一致快照，完整备份可读', t => {
  const { root, dir, meta } = fixture(t);
  const out = path.join(dir, 'backup');
  mkdirSync(out, { mode: 0o700 });
  const source = new SqliteStore(root, { readOnly: true, meta });
  try { source.vacuumInto(path.join(out, 'dbm.sqlite')); } finally { source.close(); }
  const copy = new SqliteStore(out, { readOnly: true, meta });
  try { assert.equal(copy.counts().versions, 0); } finally { copy.close(); }
});

test('正式 stdio 启动与列举仅四工具，不执行、不读库，不记录路径和非法参数', t => {
  const { env, db } = fixture(t);
  writeFileSync(db, 'intentionally-not-a-database');
  const input = [
    { method: 'initialize' }, { method: 'tools/list' },
    { method: 'tools/call', params: { name: 'maintenance' } },
    { method: 'tools/call', params: { name: 'dbm_read', arguments: { id: 'A', path: 'SYN_PRIVATE' } } },
  ].map((item, id) => JSON.stringify({ jsonrpc: '2.0', id, ...item })).join('\n') + '\n';
  const result = spawnSync(process.execPath, ['src/formal.ts'], {
    cwd: path.dirname(import.meta.dirname), env, encoding: 'utf8', input, timeout: 3000,
  });
  assert.equal(result.status, 0);
  const rows = result.stdout.trim().split('\n').map(value => JSON.parse(value));
  assert.equal(rows.find(r => r.id === 0).result.serverInfo.version, '0.2.0');
  assert.deepEqual(rows.find(r => r.id === 1).result.tools.map((tool: any) => tool.name).sort(),
    ['dbm_read', 'dbm_relations', 'dbm_save', 'dbm_search']);
  assert.equal(rows.find(r => r.id === 2).error.code, -32602);
  assert.equal(rows.find(r => r.id === 3).result.isError, true);
  assert.deepEqual(result.stderr.trim().split('\n').map(raw => JSON.parse(raw).event), ['bound', 'listed', 'called']);
  assert.ok(!result.stderr.includes(env.DBM_MCP_ROOT) && !(result.stdout + result.stderr).includes('SYN_PRIVATE'));
});

test('只确认当前操作，入参不能指定身份、路径或授权，回执无正文、标识或路径', async t => {
  const { host, prompts, receipts } = fixture(t);
  const call = host();
  for (const key of ['root', 'path', 'spaceId', 'enterpriseId', 'grant', 'sessionId', 'permission']) {
    assert.equal((await call('dbm_save', { ...create, [key]: 'SYN_PRIVATE' })).error.code, 'INVALID_ARGUMENTS');
  }
  assert.equal(prompts.length, 0);
  assert.equal((await call('dbm_save', create)).version, 1);
  assert.equal((await call('dbm_read', { id: 'A1' })).body, create.body);
  assert.equal((await call('dbm_read', { id: 'A1' })).body, create.body);
  assert.deepEqual(prompts.map(req => req.operation), ['create', 'dbm_read', 'dbm_read']);
  assert.deepEqual(prompts.map(req => req.action), ['write', 'read', 'read']);
  assert.ok(prompts.every(r => r.spaceId === spaceId && r.enterpriseId === enterpriseId && Date.parse(r.deadline) > Date.now()));
  assert.equal(receipts.length, 10);
  for (const raw of receipts) {
    const row = JSON.parse(raw);
    assert.ok(Object.keys(row).every(key => ['event', 'tool', 'status', 't', 'seq', 'version'].includes(key)));
    assert.equal(row.event, 'called');
    assert.ok(!/SYN_RAW|SYN_PRIVATE|qa-dbm|A1|synthetic-v2|once|\//.test(raw));
  }
});

test('MCP 取消通知中止在途确认，重复调用号不能借用授权', async t => {
  const { env, db } = fixture(t);
  const before = readFileSync(db);
  const controller = createDbmHost(env, { authorizer: { async confirm() { return 'write'; } } });
  t.after(() => controller.close());
  const session: Session = { initialized: true };
  const request = { jsonrpc: '2.0', id: 'cancel', method: 'tools/call', params: { name: 'dbm_save', arguments: create } };
  const pending = dispatch(request, session, controller.host);
  const duplicate = dispatch(request, session, controller.host);
  await dispatch({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'cancel' } }, session, controller.host);
  assert.equal((await duplicate)?.error?.code, -32600);
  assert.equal(((await pending)?.result as any).isError, true);
  assert.ok(readFileSync(db).equals(before));
});

test('同请求重放、冲突和缺失关系均保持记录、当前版、关系及请求的一致性', async t => {
  const { host, db } = fixture(t);
  const call = host();
  const first = await call('dbm_save', create);
  assert.ok(!first.replayed);
  assert.deepEqual(await call('dbm_save', create), { ...first, replayed: true });
  assert.equal((await call('dbm_save', { ...create, body: 'different' })).error.code, 'REQUEST_ID_CONFLICT');
  assert.equal((await call('dbm_save', { ...create, requestId: 'other' })).error.code, 'ID_EXISTS');
  const rel = { id: 'A1', version: 1, kind: 'adopted', note: 'actual' };
  const b = { ...create, requestId: 'new-b', id: 'B1', relations: [rel] };
  assert.equal((await call('dbm_save', { ...b, relations: [rel, { ...rel, id: 'missing' }] })).error.code, 'RELATION_TARGET_NOT_FOUND');
  assert.equal((await call('dbm_save', { ...b, relations: [rel, { ...rel, note: 'other' }] })).error.code, 'RELATION_CONFLICT');
  assert.equal((await call('dbm_read', { id: 'B1' })).error.code, 'NOT_FOUND');
  assert.equal((await call('dbm_save', b)).version, 1);
  const update = { op: 'revise', requestId: 'change', id: 'A1', baseVersion: 1, reason: '新依据', body: '新观察' };
  assert.equal((await call('dbm_save', update)).version, 2);
  const stale = await call('dbm_save', { ...update, requestId: 'stale' });
  assert.equal(stale.error.code, 'VERSION_CONFLICT');
  assert.equal(stale.error.currentVersion, 2);
  assert.deepEqual(await call('dbm_save', create), { ...first, replayed: true });
  const raw = new DatabaseSync(db, { readOnly: true });
  for (const [table, expected] of [['current', 2], ['records', 3], ['relations', 1], ['requests', 3]]) {
    assert.equal(raw.prepare('SELECT count(*) n FROM ' + table).get()?.n, expected);
  }
  raw.close();
});

test('可查历史基准、当前限制、失效与补证，按准确版本反查采用和反驳', async t => {
  const { host } = fixture(t);
  const call = host();
  await call('dbm_save', create);
  const kinds = ['reference', 'adopted', 'supports', 'rebuts'];
  const b = { ...create, id: 'B1', requestId: 'second', relations: kinds.map(kind => ({ id: 'A1', version: 1, kind })) };
  assert.equal((await call('dbm_save', b)).version, 1);
  const update = { id: 'A1', reason: '新证据', op: 'revise', requestId: 'r', baseVersion: 1, body: 'SYN_NEW' };
  assert.equal((await call('dbm_save', update)).version, 2);
  const { body, currentVersion, isCurrent } = await call('dbm_read', { id: 'A1', version: 1 });
  assert.deepEqual([body, currentVersion, isCurrent], [create.body, 2, false]);
  assert.equal((await call('dbm_read', { id: 'A1', version: 3 })).error.code, 'VERSION_NOT_FOUND');
  const supplement = { id: 'B1', baseVersion: 1, reason: '补证', requestId: 'e', op: 'add_evidence', evidenceRefs: ['新标签'] };
  assert.equal((await call('dbm_save', supplement)).version, 2);
  const next = await call('dbm_read', { id: 'B1' });
  assert.deepEqual(next.evidenceRefs, ['仅引用', '新标签']);
  assert.equal(next.baseVersion, 1);
  const incoming = await call('dbm_relations', { id: 'A1', version: 1, direction: 'in' });
  assert.equal(incoming.outgoing, undefined);
  assert.equal(incoming.incoming.length, 8);
  assert.deepEqual(incoming.incoming.filter((r: any) => r.sourceIsCurrent).map((r: any) => r.kind).sort(), kinds.sort());
  assert.deepEqual((await call('dbm_relations', { id: 'A1' })).incoming, []);
  const outgoing = await call('dbm_relations', { id: 'B1', direction: 'out' });
  assert.equal(outgoing.incoming, undefined);
  assert.ok(outgoing.outgoing.every((r: any) => !r.targetIsCurrent && r.targetExists && r.toVersion === 1));
  for (const [i, op] of ['limit', 'invalidate'].entries()) {
    const change = { id: 'A1', requestId: op, op, baseVersion: i + 2, reason: '适用范围变更' };
    assert.equal((await call('dbm_save', change)).version, i + 3);
    const search = await call('dbm_search', { query: 'SYN_NEW' });
    assert.equal(search.items[0].isRestricted, true);
    assert.equal(search.items[0].status, i === 0 ? '限制使用' : '已失效');
    assert.deepEqual((await call('dbm_read', { id: 'A1' })).evidenceRefs, create.evidenceRefs);
  }
  const search = await call('dbm_search', { query: 'SYN_', limit: 1 });
  assert.equal(search.total, 2);
  assert.equal(search.truncated, true);
  assert.equal((await call('dbm_search', { query: 'SYN_RAW' })).total, 1);
});

test('维护拒绝、取消、撤权和伪造开关均无输出文件，参数与异常不回显', async t => {
  const { root, dir, maintain, prompts } = fixture(t);
  const out = path.join(dir, 'out');
  const before = readdirSync(dir);
  for (const cmd of ['backup', 'export', 'verify']) {
    const args = [cmd, '--root', root, ...(cmd === 'verify' ? [] : ['--out', out])];
    for (const denied of ['timeout', 'cancelled', 'denied', cmd === 'verify' ? 'write' : 'read'] as const) {
      assert.deepEqual(await maintain(args, () => denied), { ok: false, code: 'FORBIDDEN' });
    }
    assert.deepEqual(await maintain(args, () => { throw new Error('SYN_PRIVATE'); }), { ok: false, code: 'FORBIDDEN' });
    assert.deepEqual(await maintain([...args, '--allow', 'yes']), { ok: false, code: 'USAGE' });
  }
  const args = ['backup', '--root', root, '--out', out];
  assert.deepEqual(await maintain(args, req => { assert.ok(revokeSpace(root).ok); return req.action; }),
    { ok: false, code: 'FORBIDDEN' });
  assert.deepEqual(readdirSync(dir), before);
  assert.ok(prompts.every(p => p.enterpriseId === enterpriseId && p.spaceId === spaceId));
  const invalid = spawnSync(process.execPath, ['src/maintenance.ts', 'restore', '--backup', path.join(dir, 'bad'), '--root', root],
    { cwd: path.dirname(import.meta.dirname), env: {}, encoding: 'utf8' });
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stderr, '');
  assert.ok(!invalid.stdout.includes(dir));
});

test('导出、备份和空目录恢复保留全部历史与采用关系，恢复后无权写，不覆盖目标', async t => {
  const { dir, root, db, host, maintain, meta, env, prompts } = fixture(t);
  const call = host();
  await call('dbm_save', create);
  const b = { ...create, requestId: 'b', id: 'B1', relations: [{ id: 'A1', version: 1, kind: 'adopted' }] };
  await call('dbm_save', b);
  await call('dbm_save', { id: 'A1', op: 'limit', requestId: 'limit', baseVersion: 1, reason: '变更' });
  const original = readFileSync(db);
  const exported = path.join(dir, 'out'), backup = path.join(dir, 'backup'), restored = path.join(dir, 'copy');
  const expected = { records: 2, versions: 3, relations: 1 };
  const checked = await maintain(['verify', '--root', root]);
  assert.ok(checked.ok);
  assert.deepEqual(checked.counts, expected);
  const result = await maintain(['export', '--root', root, '--out', exported]);
  assert.ok(result.ok);
  const manifest = JSON.parse(readFileSync(path.join(exported, 'manifest.json'), 'utf8'));
  for (const file of manifest.files) {
    assert.equal(createHash('sha256').update(readFileSync(path.join(exported, file.name))).digest('hex'), file.sha256);
  }
  const data = JSON.parse(readFileSync(path.join(exported, 'records.json'), 'utf8'));
  assert.deepEqual(data.counts, expected);
  assert.equal(data.records.length, 3);
  assert.equal(data.relations[0].kind, 'adopted');
  assert.match(readFileSync(path.join(exported, 'records.md'), 'utf8'), /第 2 版（当前）/);
  const saved = await maintain(['backup', '--root', root, '--out', backup]);
  assert.ok(saved.ok);
  const info = JSON.parse(readFileSync(path.join(backup, 'backup.json'), 'utf8'));
  assert.equal(info.containsAuthorization, false);
  assert.equal(info.sourceInstanceId, meta.instanceId);
  const restore = ['restore', '--backup', backup, '--root', restored];
  assert.deepEqual(await maintain(restore, () => 'read'), { ok: false, code: 'FORBIDDEN' });
  mkdirSync(restored, { mode: 0o700 });
  const result2 = await maintain(restore);
  assert.deepEqual(result2, { ok: true, counts: expected, mode: 'read-only', authoritative: false });
  assert.deepEqual(prompts.slice(-5).map(p => p.operation), ['verify', 'export', 'backup', 'restore', 'restore']);
  assert.equal((await maintain(restore)).ok, false);
  assert.equal((await maintain(['restore', '--backup', backup, '--root', root])).ok, false);
  assert.ok(readFileSync(db).equals(original));
  const checkedCopy = loadSpace(restored);
  assert.ok(checkedCopy.ok);
  assert.notEqual(checkedCopy.meta.instanceId, meta.instanceId);
  assert.equal(checkedCopy.meta.restoredFrom?.sourceInstanceId, meta.instanceId);
  const copy = new SqliteStore(restored, { readOnly: true });
  try { assert.deepEqual(copy.exportAll(), { records: data.records, current: data.current, relations: data.relations }); }
  finally { copy.close(); }
  env.DBM_MCP_ROOT = restored;
  const newCall = host();
  const count = prompts.length;
  assert.equal((await newCall('dbm_save', create)).error.code, 'READ_ONLY');
  assert.equal(prompts.length, count);
  assert.equal((await newCall('dbm_read', { id: 'A1', version: 1 })).currentVersion, 2);
  assert.equal(prompts.length, count + 1);
  assert.equal((await newCall('dbm_relations', { id: 'A1', version: 1 })).incoming[0].fromId, 'B1');
});

test('恢复拒绝伪造企业、摘要不符、伴随文件、调换目标与预置链接', async t => {
  const { dir, root, maintain } = fixture(t);
  const backup = path.join(dir, 'backup'), target = path.join(dir, 'restore');
  assert.ok((await maintain(['backup', '--root', root, '--out', backup])).ok);
  const file = path.join(backup, 'backup.json');
  const info = JSON.parse(readFileSync(file, 'utf8'));
  const args = ['restore', '--backup', backup, '--root', target];
  for (const change of [{ enterpriseId: 'other' }, { sourceInstanceId: '0'.repeat(32) },
    { files: [{ ...info.files[0], sha256: '0'.repeat(64) }] }, { counts: { ...info.counts, records: 1 } }]) {
    writeFileSync(file, JSON.stringify({ ...info, ...change }));
    assert.equal((await maintain(args)).ok, false);
    assert.ok(!readdirSync(dir).includes('restore'));
  }
  writeFileSync(file, JSON.stringify(info));
  const sidecar = path.join(backup, 'dbm.sqlite-wal');
  symlinkSync(file, sidecar);
  assert.equal((await maintain(args)).ok, false);
  unlinkSync(sidecar);
  assert.equal((await maintain(args, req => {
    mkdirSync(target, { mode: 0o700 });
    writeFileSync(path.join(target, 'sentinel'), 'KEEP');
    return req.action;
  })).ok, false);
  assert.equal(readFileSync(path.join(target, 'sentinel'), 'utf8'), 'KEEP');
  assert.deepEqual(readdirSync(target), ['sentinel']);
  const link = path.join(dir, 'link');
  symlinkSync(target, link);
  assert.equal((await maintain(['restore', '--backup', backup, '--root', link])).ok, false);
});

test('断链显式标记，核验和备份不能把不一致报告为成功', async t => {
  const { root, dir, db, host, maintain } = fixture(t);
  const call = host();
  await call('dbm_save', create);
  await call('dbm_save', { ...create, id: 'B1', requestId: 'b', relations: [{ id: 'A1', version: 1, kind: 'reference' }] });
  const raw = new DatabaseSync(db);
  raw.exec("DELETE FROM records WHERE id='A1'");
  raw.close();
  const result = await call('dbm_relations', { id: 'B1' });
  assert.equal(result.outgoing[0].targetExists, false);
  assert.equal(result.outgoing[0].targetIsCurrent, false);
  assert.equal((await maintain(['verify', '--root', root])).ok, false);
  assert.equal((await maintain(['backup', '--root', root, '--out', path.join(dir, 'backup')])).ok, false);
  assert.deepEqual(readdirSync(dir), ['root']);
});

for (const disconnect of ['stdin-end', 'stdout-error']) {
  test('stdio 在途确认遇到 ' + disconnect + ' 后拒写', t => {
    const { env, db } = fixture(t);
    const before = readFileSync(db);
    const script = `
      import { createDbmHost } from './src/formal.ts';
      import { serveStdio } from './src/rpc.ts';
      const controller = createDbmHost(process.env, { authorizer: { async confirm() {
        if ('${disconnect}' === 'stdout-error') process.stdout.emit('error', new Error('synthetic'));
        else if (!process.stdin.readableEnded) await new Promise(resolve => process.stdin.once('end', resolve));
        return 'write';
      } } });
      serveStdio(controller.host);
    `;
    const input = [{ method: 'initialize' }, { method: 'tools/call', params: { name: 'dbm_save', arguments: create } }]
      .map((item, id) => JSON.stringify({ jsonrpc: '2.0', id, ...item })).join('\n') + '\n';
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
      cwd: path.dirname(import.meta.dirname), env, input, encoding: 'utf8', timeout: 3000,
    });
    assert.equal(result.status, 0);
    assert.ok(readFileSync(db).equals(before));
    assert.match(result.stderr, /"status":"forbidden"/);
  });
}

for (const stage of ['before-write', 'before-commit', 'after-commit', 'lost-ack']) {
  test('事务核权与回执丢失 ' + stage, async t => {
    const { host, db, root } = fixture(t);
    const call = host();
    const save = SqliteStore.prototype.save;
    const fault = t.mock.method(SqliteStore.prototype, 'save', function (this: SqliteStore, ...args: Parameters<typeof save>) {
      const [input, clock, commit, write] = args;
      const result = save.call(this, input, clock,
        () => { if (stage === 'before-commit') assert.ok(revokeSpace(root).ok); commit?.(); },
        () => { if (stage === 'before-write') assert.ok(revokeSpace(root).ok); write?.(); });
      if (stage === 'after-commit') assert.ok(revokeSpace(root).ok);
      if (stage === 'lost-ack') throw new Error('SYN_PRIVATE');
      return result;
    });
    const result = await call('dbm_save', create);
    fault.mock.restore();
    const committed = stage === 'after-commit' || stage === 'lost-ack';
    assert.equal(result.error.code, stage === 'lost-ack' ? 'SAVE_OUTCOME_UNKNOWN' : committed ? 'REVOKED_AFTER_COMMIT' : 'FORBIDDEN');
    assert.equal(result.error.committed, stage === 'lost-ack' ? undefined : committed);
    assert.ok(!JSON.stringify(result).includes('SYN_PRIVATE'));
    const raw = new DatabaseSync(db, { readOnly: true });
    for (const table of ['records', 'current', 'requests']) {
      assert.equal(raw.prepare('SELECT count(*) n FROM ' + table).get()?.n, committed ? 1 : 0);
    }
    raw.close();
    assert.equal((await host()('dbm_save', create)).replayed, committed);
  });
}

test('返回前撤权不能返回读取结果或版本冲突详情', async t => {
  const { host, root } = fixture(t);
  const call = host();
  await call('dbm_save', create);
  const read = SqliteStore.prototype.read;
  t.mock.method(SqliteStore.prototype, 'read', function (this: SqliteStore, ...args: Parameters<typeof read>) {
    const result = read.apply(this, args);
    assert.ok(revokeSpace(root).ok);
    return result;
  });
  const result = await call('dbm_read', { id: 'A1' });
  assert.equal(result.error.code, 'FORBIDDEN');
  assert.ok(!JSON.stringify(result).includes(create.body));
  const save = SqliteStore.prototype.save;
  t.mock.method(SqliteStore.prototype, 'save', function (this: SqliteStore, ...args: Parameters<typeof save>) {
    const result = save.apply(this, args);
    assert.ok(revokeSpace(root).ok);
    return result;
  });
  const conflict = await host()('dbm_save', { ...create, requestId: 'other' });
  assert.equal(conflict.error.code, 'FORBIDDEN');
  assert.equal(conflict.error.currentVersion, undefined);
});

test('元数据和库的链接、原位换身份与目录调换在访问前拒绝', async t => {
  const { host, root, db, meta } = fixture(t);
  const call = host();
  const file = path.join(root, 'space.json');
  for (const target of [file, db]) {
    renameSync(target, target + '.real');
    for (const link of [linkSync, symlinkSync]) {
      link(target + '.real', target);
      assert.equal((await call('dbm_read', { id: 'A1' })).error.code, 'FORBIDDEN');
      unlinkSync(target);
    }
    renameSync(target + '.real', target);
  }
  writeFileSync(file, JSON.stringify({ ...meta, enterpriseId: 'other' }));
  assert.equal((await call('dbm_save', create)).error.code, 'FORBIDDEN');
  assert.equal((await host()('dbm_save', create)).error.code, 'FORBIDDEN');
  writeFileSync(file, JSON.stringify(meta));
  renameSync(root, root + '-old');
  symlinkSync(root + '-old', root);
  assert.equal((await call('dbm_save', create)).error.code, 'FORBIDDEN');
});

/** 真实进程边界。父进程持有读事务，子进程分派保存，另一进程执行撤权。 */
test('读锁期间成功撤权，250ms 后解锁也不能让未提交写入落库', async t => {
  const { env, root, db } = fixture(t);
  const raw = new DatabaseSync(db, { readOnly: true });
  raw.exec('BEGIN');
  const count = () => raw.prepare('SELECT count(*) n FROM records').get()?.n;
  assert.equal(count(), 0);
  const cwd = path.dirname(import.meta.dirname);
  const writer = spawn(process.execPath, ['--input-type=module', '--eval', `
    import { DatabaseSync } from 'node:sqlite';
    import { createDbmHost } from './src/formal.ts';
    import { dispatch } from './src/rpc.ts';
    // 只通知父进程已进入提交，不延缓、伪造或跳过真实 SQL。
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function(sql) {
      if (sql === 'COMMIT') process.stdout.write('COMMIT\\n');
      return exec.call(this, sql);
    };
    const controller = createDbmHost(process.env, { authorizer: { async confirm() { return 'write'; } } });
    const reply = await dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'dbm_save', arguments: ${JSON.stringify(create)} } }, { initialized: true }, controller.host);
    process.stdout.write(reply.result.content[0].text + '\\n');
    controller.close();
  `], { cwd, env, timeout: 8000 });
  const exit = new Promise(resolve => writer.once('exit', resolve));
  let output = '';
  try {
    for await (const chunk of writer.stdout) {
      if (output === '') {
        const revoked = spawnSync(process.execPath, ['src/maintenance.ts', 'revoke', '--root', root],
          { cwd, env: {}, encoding: 'utf8', timeout: 2000 });
        assert.equal(revoked.status, 0);
        assert.deepEqual(JSON.parse(revoked.stdout), { ok: true, revocation: 1 });
        assert.equal(count(), 0);
        await new Promise(resolve => setTimeout(resolve, 250));
        raw.exec('ROLLBACK');
      }
      output += chunk;
    }
    assert.equal(await exit, 0);
    const result = JSON.parse(output.trim().split('\n').at(-1)!);
    assert.deepEqual({ code: result.error?.code, rows: count() }, { code: 'DB_BUSY', rows: 0 });
    for (const table of ['requests', 'relations', 'current']) {
      assert.equal(raw.prepare('SELECT count(*) n FROM ' + table).get()?.n, 0);
    }
  } finally {
    raw.close();
    if (writer.exitCode === null) writer.kill();
  }
});

test('最终核权之后、提交之中不能回报撤权成功，提交结束后可立即撤权', async t => {
  const { root, host } = fixture(t);
  const exec = DatabaseSync.prototype.exec;
  let attempted;
  t.mock.method(DatabaseSync.prototype, 'exec', function(this: DatabaseSync, sql: string) {
    if (sql === 'COMMIT') {
      const revoked = spawnSync(process.execPath, ['src/maintenance.ts', 'revoke', '--root', root],
        { cwd: path.dirname(import.meta.dirname), env: {}, encoding: 'utf8', timeout: 2000 });
      const { ok, code, revoked: changed } = JSON.parse(revoked.stdout);
      attempted = { status: revoked.status, ok, code, revoked: changed };
    }
    return exec.call(this, sql);
  });
  const reply = await host()('dbm_save', create);
  assert.deepEqual(attempted, { status: 2, ok: false, code: 'SPACE_BUSY', revoked: false });
  assert.equal(reply.version, 1);
  assert.deepEqual(revokeSpace(root), { ok: true, revocation: 1 });
});

test('撤权在最后一个回调返回前已生效，提交必须回滚', async t => {
  const { root, db, host } = fixture(t);
  const save = SqliteStore.prototype.save;
  t.mock.method(SqliteStore.prototype, 'save', function(this: SqliteStore, ...args: Parameters<typeof save>) {
    const [input, now, check, write] = args;
    return save.call(this, input, now, () => {
      check?.();
      assert.ok(revokeSpace(root).ok);
    }, write);
  });
  const result = await host()('dbm_save', create);
  const raw = new DatabaseSync(db, { readOnly: true });
  try {
    assert.equal(raw.prepare('SELECT count(*) n FROM records').get()?.n, 0);
    assert.equal(result.error.code, 'FORBIDDEN');
  } finally { raw.close(); }
});

test('异常残留锁和调换为链接的锁均不可绕过或自动清理', async t => {
  const { root, dir, host, db } = fixture(t);
  const lock = path.join(root, '.dbm-commit.lock');
  const sentinel = path.join(dir, 'keep');
  mkdirSync(sentinel, { mode: 0o700 });
  writeFileSync(path.join(sentinel, 'synthetic'), 'KEEP');
  const call = host();
  const before = readFileSync(db);
  for (const kind of ['directory', 'symlink']) {
    if (kind === 'directory') mkdirSync(lock, { mode: 0o700 });
    else symlinkSync(sentinel, lock);
    const result = await call('dbm_save', create);
    assert.equal(result.error.code, 'DB_BUSY');
    assert.equal(result.error.committed, false);
    assert.ok(readFileSync(db).equals(before));
    const revoked = spawnSync(process.execPath, ['src/maintenance.ts', 'revoke', '--root', root],
      { cwd: path.dirname(import.meta.dirname), env: {}, encoding: 'utf8' });
    const response = JSON.parse(revoked.stdout);
    assert.equal(revoked.status, 2);
    assert.equal(response.ok, false);
    assert.equal(response.code, 'SPACE_BUSY');
    assert.equal(response.revoked, false);
    assert.match(response.message, /重试/);
    assert.ok(readdirSync(root).includes('.dbm-commit.lock'));
    assert.equal(readFileSync(path.join(sentinel, 'synthetic'), 'utf8'), 'KEEP');
    if (kind === 'directory') renameSync(lock, path.join(dir, 'held'));
  }
});
