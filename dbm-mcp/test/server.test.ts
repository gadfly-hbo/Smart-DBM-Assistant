/**
 * 离线自测：真实拉起 stdio 子进程，走 initialize → initialized → ping → tools/list → tools/call，
 * 覆盖正常读取与各类拒绝。只用仓内合成样例与测试内自造的临时合成包，不访问仓外、宿主或配置。
 * 运行：node --test dbm-mcp/test/*.test.ts
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../src/server.ts', import.meta.url));
const SAMPLE = fileURLToPath(new URL('../data/synthetic/qinglan-space.json', import.meta.url));
const TMP_ROOT = fileURLToPath(new URL('./.test-tmp/', import.meta.url));

type Env = Record<string, string | undefined>;
type RpcId = string | number | null;
interface RpcError {
  code: number;
  message: string;
}
interface RpcMessage {
  jsonrpc?: string;
  id?: RpcId;
  result?: any;
  error?: RpcError;
}
interface Exit {
  code: number | null;
  signal: string | null;
}

/** 极简 stdio 客户端：按行收发 JSON-RPC，按 id 关联响应，另存 stderr 供回执断言。 */
class Client {
  readonly child: ChildProcessWithoutNullStreams;
  readonly exit: Promise<Exit>;
  readonly outLines: string[] = [];
  readonly errLines: string[] = [];
  readonly badOut: string[] = [];
  private readonly pending = new Map<string, (m: RpcMessage) => void>();
  private nextId = 1;
  private closed = false;

  constructor(env: Env) {
    this.child = spawn(process.execPath, [SERVER], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.exit = new Promise((resolve) => this.child.on('exit', (code, signal) => resolve({ code, signal })));
    this.child.stdin.on('error', () => {});
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    let out = '';
    this.child.stdout.on('data', (chunk: string) => {
      out += chunk;
      for (let i = out.indexOf('\n'); i >= 0; i = out.indexOf('\n')) {
        const line = out.slice(0, i);
        out = out.slice(i + 1);
        this.outLines.push(line);
        if (line.trim().length === 0) continue;
        try {
          const msg = JSON.parse(line) as RpcMessage;
          const key = msg.id === undefined ? undefined : String(msg.id);
          const resolver = key === undefined ? undefined : this.pending.get(key);
          if (resolver) {
            this.pending.delete(key as string);
            resolver(msg);
          }
        } catch {
          this.badOut.push(line);
        }
      }
    });
    let err = '';
    this.child.stderr.on('data', (chunk: string) => {
      err += chunk;
      for (let i = err.indexOf('\n'); i >= 0; i = err.indexOf('\n')) {
        this.errLines.push(err.slice(0, i));
        err = err.slice(i + 1);
      }
    });
  }

  get stdout(): string {
    return this.outLines.join('\n');
  }
  get stderr(): string {
    return this.errLines.join('\n');
  }
  receipts(): any[] {
    return this.errLines
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l));
  }
  send(raw: string): void {
    this.child.stdin.write(raw + '\n');
  }
  notify(method: string, params?: unknown): void {
    this.send(JSON.stringify({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) }));
  }
  request(method: string, params?: unknown, id?: RpcId): Promise<RpcMessage> {
    const key = id === undefined ? this.nextId++ : id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(String(key))) {
          this.pending.delete(String(key));
          reject(new Error(`timeout: ${method}`));
        }
      }, 8000);
      timer.unref();
      this.pending.set(String(key), (m) => {
        clearTimeout(timer);
        resolve(m);
      });
      this.send(JSON.stringify({ jsonrpc: '2.0', id: key, method, ...(params === undefined ? {} : { params }) }));
    });
  }
  read(args: unknown): Promise<RpcMessage> {
    return this.request('tools/call', { name: 'dbm_read', arguments: args });
  }
  async init(): Promise<RpcMessage> {
    const r = await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'offline-test', version: '0' },
    });
    this.notify('notifications/initialized');
    return r;
  }
  async close(): Promise<Exit> {
    if (!this.closed) {
      this.closed = true;
      this.child.stdin.end();
    }
    return this.exit;
  }
}

function tmpDir(): string {
  mkdirSync(TMP_ROOT, { recursive: true });
  return mkdtempSync(path.join(TMP_ROOT, 'case-'));
}

function rec(id: string, version: number, body = `body ${id} v${version}`): Record<string, unknown> {
  return {
    id,
    version,
    title: `title ${id}`,
    category: '业务认知',
    status: '可采用',
    body,
    source: { kind: 'synthetic', ref: `SYN-${id}-v${version}` },
    writtenAt: '2026-05-01T00:00:00+08:00',
  };
}

function pack(spaceId: string, records: unknown[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ schema: 'dbm-mcp/synthetic-pack@1', synthetic: true, spaceId, records, ...extra });
}

const GOOD_SPACE = 'syn-test-space';
const GOOD_RECORDS = [rec('M02', 2), rec('M02', 3), rec('P05', 1)];
const SENTINEL = 'OTHER_SPACE_SENTINEL';
const SAMPLE_SPACE = 'syn-qinglan-001';

function bindEnv(packPath: string, spaceId: string): Env {
  return { DBM_MCP_SPACE: packPath, DBM_MCP_SPACE_ID: spaceId };
}

function textOf(msg: RpcMessage): any {
  assert.equal(msg.error, undefined, `unexpected rpc error: ${JSON.stringify(msg.error)}`);
  assert.equal(msg.result.isError, false, `unexpected tool error: ${JSON.stringify(msg.result)}`);
  assert.equal(msg.result.content.length, 1);
  assert.equal(msg.result.content[0].type, 'text');
  return JSON.parse(msg.result.content[0].text);
}

function errorOf(msg: RpcMessage): any {
  assert.equal(msg.error, undefined, `unexpected rpc error: ${JSON.stringify(msg.error)}`);
  assert.equal(msg.result.isError, true);
  return JSON.parse(msg.result.content[0].text).error;
}

async function expectRefusal(env: Env, code: string): Promise<Client> {
  const c = new Client(env);
  const exit = await c.exit;
  assert.equal(exit.code, 2, `stderr: ${c.stderr}`);
  assert.equal(c.outLines.filter((l) => l.trim().length > 0).length, 0, `stdout must stay empty: ${c.stdout}`);
  const receipts = c.receipts();
  assert.equal(receipts.at(-1).event, 'refused');
  assert.equal(receipts.at(-1).status, code);
  return c;
}

after(() => {
  rmSync(TMP_ROOT, { recursive: true, force: true });
});

test('未绑定：缺少路径或空间 ID、相对路径均拒绝启动，stdout 无输出且不回显路径', async () => {
  const dir = tmpDir();
  const p = path.join(dir, 'good.json');
  writeFileSync(p, pack(GOOD_SPACE, GOOD_RECORDS));
  const cases: Env[] = [
    {},
    { DBM_MCP_SPACE: p },
    { DBM_MCP_SPACE_ID: GOOD_SPACE },
    { DBM_MCP_SPACE: 'relative/good.json', DBM_MCP_SPACE_ID: GOOD_SPACE },
    { DBM_MCP_SPACE: p, DBM_MCP_SPACE_ID: '../' },
  ];
  for (const env of cases) {
    const c = await expectRefusal(env, 'UNBOUND');
    assert.equal(c.stderr.includes(dir), false);
    assert.equal(c.stderr.includes(p), false);
  }
});

test('绑定不符：批准空间与包声明空间不一致时拒绝', async () => {
  const dir = tmpDir();
  const p = path.join(dir, 'other.json');
  writeFileSync(p, pack('syn-other-space', [rec('X01', 1, SENTINEL)]));
  const c = await expectRefusal(bindEnv(p, GOOD_SPACE), 'SPACE_MISMATCH');
  assert.equal(c.stderr.includes(SENTINEL), false);
});

test('非合成包：synthetic 不为 true 或 schema 不符时拒绝', async () => {
  const dir = tmpDir();
  const a = path.join(dir, 'real.json');
  writeFileSync(a, pack(GOOD_SPACE, GOOD_RECORDS, { synthetic: false }));
  await expectRefusal(bindEnv(a, GOOD_SPACE), 'NOT_SYNTHETIC');
  const b = path.join(dir, 'schema.json');
  writeFileSync(b, pack(GOOD_SPACE, GOOD_RECORDS, { schema: 'anything/else@9' }));
  await expectRefusal(bindEnv(b, GOOD_SPACE), 'NOT_SYNTHETIC');
});

test('重复/歧义：同一 (id, version) 出现两次时拒绝整个包', async () => {
  const dir = tmpDir();
  const p = path.join(dir, 'dup.json');
  writeFileSync(p, pack(GOOD_SPACE, [rec('M02', 3), rec('P05', 1), rec('M02', 3, 'second copy')]));
  await expectRefusal(bindEnv(p, GOOD_SPACE), 'AMBIGUOUS_RECORD');
});

test('畸形包：非法 JSON、空记录、坏字段、目录、符号链接、缺失文件均拒绝且不泄漏路径', async () => {
  const dir = tmpDir();
  const bad = path.join(dir, 'bad.json');
  writeFileSync(bad, '{"schema":');
  await expectRefusal(bindEnv(bad, GOOD_SPACE), 'PACK_INVALID');
  const empty = path.join(dir, 'empty.json');
  writeFileSync(empty, pack(GOOD_SPACE, []));
  await expectRefusal(bindEnv(empty, GOOD_SPACE), 'PACK_INVALID');
  const field = path.join(dir, 'field.json');
  writeFileSync(field, pack(GOOD_SPACE, [{ ...rec('M02', 1), version: 0 }]));
  await expectRefusal(bindEnv(field, GOOD_SPACE), 'PACK_INVALID');
  const extra = path.join(dir, 'extra.json');
  writeFileSync(extra, pack(GOOD_SPACE, [{ ...rec('M02', 1), path: '/x' }]));
  await expectRefusal(bindEnv(extra, GOOD_SPACE), 'PACK_INVALID');
  await expectRefusal(bindEnv(dir, GOOD_SPACE), 'PACK_UNREADABLE');
  await expectRefusal(bindEnv(path.join(dir, 'missing.json'), GOOD_SPACE), 'PACK_UNREADABLE');
  const target = path.join(dir, 'target.json');
  const link = path.join(dir, 'link.json');
  writeFileSync(target, pack(GOOD_SPACE, GOOD_RECORDS));
  try {
    symlinkSync(target, link);
  } catch {
    return; // 环境不允许建符号链接时跳过该子项
  }
  const c = await expectRefusal(bindEnv(link, GOOD_SPACE), 'PACK_UNREADABLE');
  assert.equal(c.stderr.includes(dir), false);
  assert.equal(c.stderr.includes(link), false);
});

test('协议握手：initialize 回显受支持版本且仅声明 tools；initialized 不应答；ping 返回空对象；关闭后退出码 0', async () => {
  const c = new Client(bindEnv(SAMPLE, SAMPLE_SPACE));
  const init = await c.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.deepEqual(init.result.serverInfo, { name: 'dbm-mcp', version: '0.1.0' });
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
  const before = c.outLines.length;
  c.notify('notifications/initialized');
  c.notify('notifications/cancelled', { requestId: 1 });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(c.outLines.length, before, 'notifications must not be answered');
  assert.deepEqual((await c.request('ping')).result, {});
  const fallback = await c.request('initialize', { protocolVersion: '1999-01-01' });
  assert.equal(fallback.result.protocolVersion, '2025-06-18');
  assert.equal((await c.close()).code, 0);
});

test('tools/list 仅列出 dbm_read，schema 封闭；回执区分 listed 与 called', async () => {
  const c = new Client(bindEnv(SAMPLE, SAMPLE_SPACE));
  await c.init();
  const list = await c.request('tools/list');
  assert.equal(list.result.tools.length, 1);
  const tool = list.result.tools[0];
  assert.equal(tool.name, 'dbm_read');
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['id', 'version']);
  assert.deepEqual(tool.inputSchema.required, ['id']);
  assert.equal(tool.annotations.readOnlyHint, true);
  const receipts = c.receipts();
  assert.ok(receipts.some((r) => r.event === 'listed' && r.tools[0] === 'dbm_read'));
  assert.equal(receipts.some((r) => r.event === 'called'), false);
  await c.close();
});

test('未 initialize 即调用：拒绝且不计入 called 回执', async () => {
  const c = new Client(bindEnv(SAMPLE, SAMPLE_SPACE));
  assert.equal((await c.request('tools/list')).error?.code, -32000);
  assert.equal((await c.read({ id: 'M02' })).error?.code, -32000);
  assert.equal(c.receipts().some((r) => r.event === 'called'), false);
  assert.equal(c.stdout.includes('乙批'), false);
  await c.close();
});

test('协议错误：未知方法、未知工具、畸形 JSON、批量与缺 jsonrpc 均正确应答且不影响后续', async () => {
  const c = new Client(bindEnv(SAMPLE, SAMPLE_SPACE));
  await c.init();
  assert.equal((await c.request('resources/list')).error?.code, -32601);
  assert.equal((await c.request('tools/call', { name: 'dbm_save', arguments: { id: 'M02' } })).error?.code, -32602);
  c.send('{bad json');
  c.send('[{"jsonrpc":"2.0","id":1,"method":"ping"}]');
  c.send('{"id":7,"method":"ping"}');
  const pong = await c.request('ping', undefined, 'after-errors');
  assert.deepEqual(pong.result, {});
  const parsed = c.outLines.filter((l) => l.trim()).map((l) => JSON.parse(l) as RpcMessage);
  const parseErr = parsed.find((m) => m.error?.code === -32700);
  assert.ok(parseErr);
  assert.equal(parseErr.id, null);
  const invalid = parsed.filter((m) => m.error?.code === -32600);
  assert.equal(invalid.length, 2);
  assert.equal(c.badOut.length, 0);
  await c.close();
});

test('正常读取：省略 version 取当前版；指定 version 取准确版本并标明是否当前；重复读取幂等', async () => {
  const c = new Client(bindEnv(SAMPLE, SAMPLE_SPACE));
  await c.init();
  const cur = textOf(await c.read({ id: 'M02' }));
  assert.equal(cur.spaceId, SAMPLE_SPACE);
  assert.equal(cur.id, 'M02');
  assert.equal(cur.version, 4);
  assert.equal(cur.isCurrent, true);
  assert.equal(cur.currentVersion, 4);
  assert.equal(cur.title, '已推荐新品后追加 20 元券的经济性');
  assert.equal(cur.category, '影响机制');
  assert.equal(cur.status, '限制使用');
  assert.match(cur.body, /目标层条款/);
  assert.deepEqual(cur.source, { kind: 'synthetic', ref: 'SYN-M02-v4' });
  assert.equal(cur.writtenAt, '2026-06-10T15:30:00+08:00');

  const old = textOf(await c.read({ id: 'M02', version: 3 }));
  assert.equal(old.version, 3);
  assert.equal(old.isCurrent, false);
  assert.equal(old.currentVersion, 4);
  assert.match(old.body, /乙批加券组回流率/);

  assert.equal(textOf(await c.read({ id: 'P05' })).version, 2);
  const p1 = textOf(await c.read({ id: 'P05', version: 1 }));
  assert.equal(p1.version, 1);
  assert.equal(p1.isCurrent, false);
  assert.match(p1.body, /M02 第 3 版/);

  assert.deepEqual(textOf(await c.read({ id: 'M02', version: 3 })), old);
  const receipts = c.receipts().filter((r) => r.event === 'called');
  assert.deepEqual(
    receipts.map((r) => r.status),
    ['ok', 'ok', 'ok', 'ok', 'ok'],
  );
  assert.deepEqual(
    receipts.map((r) => r.version),
    [4, 3, 2, 1, 3],
  );
  await c.close();
});

test('错 ID 与跨范围：另一空间独有记录与任意错 ID 返回同样的 NOT_FOUND，不泄漏哨兵', async () => {
  const dir = tmpDir();
  const p = path.join(dir, 'good.json');
  writeFileSync(p, pack(GOOD_SPACE, GOOD_RECORDS));
  const c = new Client(bindEnv(p, GOOD_SPACE));
  await c.init();
  const cross = errorOf(await c.read({ id: 'X01' }));
  const wrong = errorOf(await c.read({ id: 'Z99' }));
  const wrongWithVersion = errorOf(await c.read({ id: 'Z99', version: 1 }));
  assert.equal(cross.code, 'NOT_FOUND');
  assert.deepEqual(wrong, cross);
  assert.deepEqual(wrongWithVersion, cross);
  assert.equal(c.stdout.includes(SENTINEL), false);
  assert.equal(c.stderr.includes(SENTINEL), false);
  await c.close();
});

test('版本不存在：记录存在但无该版本返回 VERSION_NOT_FOUND，区别于记录不存在', async () => {
  const c = new Client(bindEnv(SAMPLE, SAMPLE_SPACE));
  await c.init();
  const e = errorOf(await c.read({ id: 'M02', version: 99 }));
  assert.equal(e.code, 'VERSION_NOT_FOUND');
  assert.equal(errorOf(await c.read({ id: 'M02', version: 1 })).code, 'VERSION_NOT_FOUND');
  assert.equal(errorOf(await c.read({ id: 'Z99', version: 99 })).code, 'NOT_FOUND');
  await c.close();
});

test('畸形入参：路径/企业/空间/权限字段、类型错误、越界版本一律 INVALID_ARGUMENTS 且不回显原值', async () => {
  const c = new Client(bindEnv(SAMPLE, SAMPLE_SPACE));
  await c.init();
  const cases: unknown[] = [
    { id: 'M02', path: '/etc/passwd' },
    { id: 'M02', spaceId: 'syn-other-001' },
    { id: 'M02', enterprise: 'qinglan' },
    { id: 'M02', permission: 'admin' },
    { id: 'M02', version: '3' },
    { id: 'M02', version: 0 },
    { id: 'M02', version: -1 },
    { id: 'M02', version: 1.5 },
    { id: 'M02', version: null },
    { id: 'M02', version: 1_000_001 },
    { id: '' },
    { id: 42 },
    { id: null },
    { id: '../x' },
    { id: 'a/b' },
    { id: 'M02\n' },
    { id: 'M02', version: true },
    { version: 1 },
    {},
    'M02',
    ['M02'],
    null,
  ];
  for (const args of cases) {
    const msg = await c.read(args);
    const e = errorOf(msg);
    assert.equal(e.code, 'INVALID_ARGUMENTS', JSON.stringify(args));
    const raw = msg.result.content[0].text;
    assert.equal(raw.includes('/etc/passwd'), false);
    assert.equal(raw.includes('admin'), false);
    assert.equal(raw.includes('syn-other-001'), false);
  }
  const receipts = c.receipts().filter((r) => r.event === 'called');
  assert.equal(receipts.length, cases.length);
  assert.ok(receipts.every((r) => r.status === 'invalid_arguments' && r.version === undefined));
  await c.close();
});

test('回执最小化：stderr 仅含时间/序号/事件/工具名/状态/版本，不含正文、ID、路径；stdout 每行均为 JSON-RPC', async () => {
  const dir = tmpDir();
  const p = path.join(dir, 'good.json');
  writeFileSync(p, pack(GOOD_SPACE, GOOD_RECORDS, { note: 'SECRET_NOTE' }));
  const c = new Client(bindEnv(p, GOOD_SPACE));
  await c.init();
  await c.request('tools/list');
  await c.read({ id: 'M02', version: 2 });
  await c.read({ id: 'Z99' });
  await c.read({ id: 'M02', path: p });
  await c.close();

  const allowed = new Set(['t', 'seq', 'event', 'tool', 'status', 'version', 'tools']);
  const receipts = c.receipts();
  // bound ×1、listed ×1、called ×3
  assert.equal(receipts.length, 5);
  for (const r of receipts) {
    for (const k of Object.keys(r)) assert.ok(allowed.has(k), `unexpected receipt key ${k}`);
    assert.match(r.t, /^\d{4}-\d{2}-\d{2}T/);
  }
  const seqs = receipts.map((r) => r.seq);
  assert.deepEqual(seqs, seqs.slice().sort((a, b) => a - b));
  assert.equal(new Set(seqs).size, seqs.length);
  assert.equal(receipts.some((r) => r.event === 'listed'), true);
  assert.equal(receipts.some((r) => r.event === 'called' && r.status === 'not_found'), true);
  assert.equal(receipts.some((r) => r.event === 'called' && r.status === 'invalid_arguments'), true);
  for (const secret of ['M02', 'Z99', 'body M02', 'SECRET_NOTE', dir, p, SERVER, TMP_ROOT]) {
    assert.equal(c.stderr.includes(secret), false, `stderr leaked ${secret}`);
  }
  for (const line of c.outLines.filter((l) => l.trim())) {
    const m = JSON.parse(line) as RpcMessage;
    assert.equal(m.jsonrpc, '2.0');
    assert.equal(line.includes(dir), false);
  }
  assert.equal(c.badOut.length, 0);
});

test('超大行被拒后服务仍可应答；CRLF 与空行可容忍', async () => {
  const c = new Client(bindEnv(SAMPLE, SAMPLE_SPACE));
  await c.init();
  c.send('{"jsonrpc":"2.0","id":"big","method":"ping","params":{"x":"' + 'a'.repeat(2 * 1024 * 1024) + '"}}');
  c.send('\r\n');
  const after = await c.request('ping', undefined, 'after-big');
  assert.deepEqual(after.result, {});
  const parsed = c.outLines.filter((l) => l.trim()).map((l) => JSON.parse(l) as RpcMessage);
  const tooLarge = parsed.filter((m) => m.error?.code === -32600);
  assert.equal(tooLarge.length, 1);
  assert.equal(tooLarge[0].id, null);
  const read = textOf(await c.read({ id: 'D01' }));
  assert.equal(read.version, 1);
  await c.close();
});
