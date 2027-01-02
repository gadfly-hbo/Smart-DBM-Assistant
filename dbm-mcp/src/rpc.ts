/**
 * 共用 stdio JSON-RPC 2.0 循环（阶段一已实测的协商与帧处理）。
 * stdout 只写协议响应；回执只写 stderr。业务入口只需提供工具表与调用函数。
 */
import { receipt } from './receipt.ts';

const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_LINE_BYTES = 1024 * 1024;

interface RpcError {
  code: number;
  message: string;
}

interface RpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: RpcError;
}

type RpcId = string | number | null;

export interface ToolReply {
  text: string;
  isError: boolean;
  receiptStatus: string;
  version?: number;
}

export interface RpcHost {
  readonly serverName: string;
  readonly serverVersion: string;
  readonly instructions: string;
  /** 仅暴露的工具名；tools/call 的 name 不在表中时由协议层拒绝。 */
  readonly toolNames: readonly string[];
  listTools(): readonly unknown[];
  callTool(name: string, args: unknown, signal?: AbortSignal): Promise<ToolReply> | ToolReply;
}

function ok(id: RpcId, result: unknown): RpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function err(id: RpcId, code: number, message: string): RpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

interface Writer {
  send(msg: RpcResponse): void;
  flush(): Promise<void>;
}

/** 逐行串行写出并等待 flush，尊重 stdout 背压，保证响应顺序。 */
function makeWriter(): Writer {
  let chain: Promise<void> = Promise.resolve();
  return {
    send(msg: RpcResponse): void {
      const line = JSON.stringify(msg) + '\n';
      chain = chain.then(
        () =>
          new Promise<void>((resolve) => {
            process.stdout.write(line, () => resolve());
          }),
      );
    },
    flush(): Promise<void> {
      return chain;
    },
  };
}

function protocolVersion(requested: unknown): string {
  return typeof requested === 'string' && SUPPORTED_PROTOCOLS.includes(requested)
    ? requested
    : SUPPORTED_PROTOCOLS[0];
}

export interface Session {
  initialized: boolean;
  pending?: Map<RpcId, AbortController>;
  disconnected?: boolean;
}

/** 返回 null 表示不应答（通知）。 */
export async function dispatch(msg: unknown, session: Session, host: RpcHost): Promise<RpcResponse | null> {
  if (!isPlainObject(msg)) return err(null, -32600, 'Invalid Request');
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
  const rawId = msg.id;
  const id: RpcId = hasId && (typeof rawId === 'string' || typeof rawId === 'number') ? rawId : null;
  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return err(hasId ? id : null, -32600, 'Invalid Request');
  }
  if (!hasId) {
    if (msg.method === 'notifications/cancelled' && isPlainObject(msg.params)) {
      session.pending?.get(msg.params.requestId as RpcId)?.abort();
    }
    return null;
  }
  if (id === null) return err(null, -32600, 'Invalid Request');
  switch (msg.method) {
    case 'initialize': {
      const params = isPlainObject(msg.params) ? msg.params : {};
      session.initialized = true;
      return ok(id, {
        protocolVersion: protocolVersion(params.protocolVersion),
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: host.serverName, version: host.serverVersion },
        instructions: host.instructions,
      });
    }
    case 'ping':
      return ok(id, {});
    case 'tools/list': {
      if (!session.initialized) return err(id, -32000, 'Server not initialized');
      const tools = host.listTools();
      receipt({ event: 'listed', tools: [...host.toolNames] });
      return ok(id, { tools });
    }
    case 'tools/call': {
      if (!session.initialized) return err(id, -32000, 'Server not initialized');
      const params = msg.params;
      if (!isPlainObject(params) || typeof params.name !== 'string' || !host.toolNames.includes(params.name)) {
        return err(id, -32602, 'Unknown tool');
      }
      if (session.disconnected) return err(id, -32000, 'Connection closed');
      const pending = session.pending ??= new Map();
      if (pending.has(id)) return err(id, -32600, 'Duplicate request');
      const action = new AbortController();
      pending.set(id, action);
      let reply: ToolReply;
      try {
        reply = await host.callTool(params.name, params.arguments, action.signal);
      } catch {
        // 原始异常不进入协议或日志。
        reply = {
          text: JSON.stringify({ error: { code: 'INTERNAL', message: '服务内部错误，未返回原始异常。' } }),
          isError: true,
          receiptStatus: 'internal',
        };
      } finally {
        pending.delete(id);
      }
      receipt({
        event: 'called',
        tool: params.name,
        status: reply.receiptStatus,
        ...(reply.version === undefined ? {} : { version: reply.version }),
      });
      return ok(id, { content: [{ type: 'text', text: reply.text }], isError: reply.isError });
    }
    default:
      return err(id, -32601, 'Method not found');
  }
}

function handleLine(line: string, session: Session, host: RpcHost, writer: Writer): void {
  const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
  if (Buffer.byteLength(trimmed) > MAX_LINE_BYTES) {
    writer.send(err(null, -32600, 'Request too large'));
    return;
  }
  if (trimmed.trim().length === 0) return;
  let msg: unknown;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    writer.send(err(null, -32700, 'Parse error'));
    return;
  }
  void dispatch(msg, session, host).then((response) => {
    if (response) writer.send(response);
  });
}

/** 启动已实测的 stdio 协商循环。调用前应完成绑定并写出 bound/refused 回执。 */
export function serveStdio(host: RpcHost): void {
  const session: Session = { initialized: false };
  const writer = makeWriter();
  let buffer = '';
  let discarding = false;

  // 断开时只中止尚在等待的请求。已有同步结果仍随 writer 正常发出。
  const disconnect = () => {
    session.disconnected = true;
    for (const action of session.pending?.values() ?? []) action.abort();
  };
  process.stdout.on('error', disconnect);
  process.stdout.on('close', disconnect);
  process.stdin.on('error', disconnect);
  process.stdin.on('close', disconnect);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    if (discarding) {
      const nl = chunk.indexOf('\n');
      if (nl < 0) return;
      discarding = false;
      buffer = chunk.slice(nl + 1);
    } else {
      buffer += chunk;
    }
    for (let idx = buffer.indexOf('\n'); idx >= 0; idx = buffer.indexOf('\n')) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      handleLine(line, session, host, writer);
    }
    if (Buffer.byteLength(buffer) > MAX_LINE_BYTES) {
      buffer = '';
      discarding = true;
      writer.send(err(null, -32600, 'Request too large'));
    }
  });
  process.stdin.on('end', () => {
    disconnect();
    void writer.flush().then(() => {
      process.exitCode = 0;
    });
  });
}
