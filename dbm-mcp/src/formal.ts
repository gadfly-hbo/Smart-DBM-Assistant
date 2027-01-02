/**
 * 正式个人试用入口：单用户、单企业、单权威副本，只暴露四个工具。
 * 启动方只提供绝对目录与预期空间 ID；默认无权，每次业务操作由本机原生确认对话授予权限。
 * stdout 只写协议；stderr 只写无敏感内容的最小回执。
 */
import { AuthManager, MacDialogAuthorizer, type AuthScope, type Authorizer, type Grant, type Operation } from './auth.ts';
import { receipt } from './receipt.ts';
import { serveStdio, type RpcHost, type ToolReply } from './rpc.ts';
import { DatabaseMismatch, SqliteStore, type SaveInput } from './sqliteStore.ts';
import { loadSpace, type SpaceMeta } from './space.ts';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  FORMAL_TOOLS,
  FORMAL_TOOL_NAMES,
  parseReadArgs,
  parseRelationsArgs,
  parseSaveArgs,
  parseSearchArgs,
  type SearchArgs, type ReadArgs, type RelationsArgs,
} from './formalTools.ts';

class AuthorizationRevoked extends Error {}

const SERVER_NAME = 'dbm-mcp';
const SERVER_VERSION = '0.2.0';
const SPACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ALLOWED_ENV = new Set(['DBM_MCP_ROOT', 'DBM_MCP_SPACE_ID']);

const INSTRUCTIONS =
  '当前服务绑定一个本机企业模型空间。默认无权；每次搜索、读取、关系查询或维护前，会弹出固定的 macOS 本机确认，' +
  '明确显示企业、空间、操作和期限，仅限本次请求。“仅查”不能用于 dbm_save。“允许维护”才可在期限内写入。' +
  '拒绝、超时、撤权、换根或身份改变都会使授予失效。四个工具只操作该空间的经营记录，不接受路径、企业、空间、权限或会话字段；' +
  '外部证据只按引用保存，不读取外部路径。dbm_read 还原当前或历史准确版本；dbm_save 基于明确基准版生成新版本并保留历史；' +
  'dbm_relations 返回可见双向关系并区分参考、实际采用、支持和反驳。';

export class FormalSetupError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export interface FormalBinding {
  root: string;
  spaceId: string;
}

export function parseFormalBinding(env: Record<string, string | undefined>): FormalBinding | null {
  for (const key of Object.keys(env)) {
    if (key.startsWith('DBM_MCP_') && !ALLOWED_ENV.has(key)) return null;
  }
  const root = env.DBM_MCP_ROOT;
  const spaceId = env.DBM_MCP_SPACE_ID;
  if (typeof root !== 'string' || root.length === 0 || !root.startsWith('/')) return null;
  if (typeof spaceId !== 'string' || !SPACE_ID_PATTERN.test(spaceId)) return null;
  return { root, spaceId };
}

function errorReply(status: string, error: Record<string, unknown>, version?: number): ToolReply {
  return {
    text: JSON.stringify({ error }),
    isError: true,
    receiptStatus: status,
    ...(version === undefined ? {} : { version }),
  };
}

function okReply(value: unknown, status: string, version?: number): ToolReply {
  return {
    text: JSON.stringify(value),
    isError: false,
    receiptStatus: status,
    ...(version === undefined ? {} : { version }),
  };
}

function notFoundReply(code: 'NOT_FOUND' | 'VERSION_NOT_FOUND', version?: number): ToolReply {
  return errorReply(
    code === 'NOT_FOUND' ? 'not_found' : 'version_not_found',
    {
      code,
      message:
        code === 'NOT_FOUND'
          ? '绑定空间内没有该记录。此结果不代表其他空间或原端存在或不存在。'
          : '该记录在绑定空间内没有这个版本。',
      detail: 'within_bound_space',
    },
    code === 'VERSION_NOT_FOUND' ? version : undefined,
  );
}

export interface DbmHost {
  host: RpcHost;
  close(): void;
}

export interface FormalDeps {
  authorizer?: Authorizer;
  now?: () => number;
}

/** 构造与生产入口完全相同的 dispatch；测试仅可注入授权替身，生产入口固定使用原生对话框。 */
export function createDbmHost(env: Record<string, string | undefined>, deps: FormalDeps = {}): DbmHost {
  const binding = parseFormalBinding(env);
  if (!binding) throw new FormalSetupError('UNBOUND');
  const loaded = loadSpace(binding.root, binding.spaceId);
  if (!loaded.ok) throw new FormalSetupError(loaded.code);
  const auth = new AuthManager({
    authorizer: deps.authorizer ?? new MacDialogAuthorizer(),
    ...(deps.now === undefined ? {} : { now: deps.now }),
  });
  let closed = false;
  // 绑定贯穿进程。换根、换实例或撤权后，必须由启动方重新绑定。
  const reload = (duringCommit = false): SpaceMeta | null => {
    if (closed) return null;
    const result = loadSpace(binding.root, binding.spaceId, duringCommit);
    return result.ok && result.binding === loaded.binding ? result.meta : null;
  };
  const revalidate = (grant: Grant, duringCommit = false): boolean => {
    const meta = reload(duringCommit);
    return Boolean(meta && auth.assert(grant, meta));
  };

  const requireAuth = async (
    scope: AuthScope,
    meta: SpaceMeta,
    operation: Operation,
    signal?: AbortSignal,
  ): Promise<{ ok: true; grant: Grant } | { ok: false; reply: ToolReply }> => {
    if (scope === 'write' && (meta.mode !== 'write' || !meta.authoritative)) {
      return {
        ok: false,
        reply: errorReply('read_only', {
          code: 'READ_ONLY',
          message: '该空间是恢复副本或只读空间，不能写入。',
          detail: 'restored_copy',
        }),
      };
    }
    const decision = await auth.authorize(scope, meta, reload, operation, signal);
    if (!decision.ok) {
      return {
        ok: false,
        reply: errorReply('forbidden', {
          code: 'FORBIDDEN',
          message: '未获得本次操作所需的本机确认，或授予已失效。',
          detail: decision.code === 'DENIED' ? 'denied' : decision.code === 'TIMEOUT' ? 'timeout' : 'unavailable',
        }),
      };
    }
    if (!revalidate(decision.grant)) {
      return {
        ok: false,
        reply: errorReply('forbidden', {
          code: 'FORBIDDEN',
          message: '授予已失效，请重新确认。',
          detail: 'invalidated',
        }),
      };
    }
    return decision;
  };

  const callTool = async (name: string, rawArgs: unknown, signal?: AbortSignal): Promise<ToolReply> => {
    let scope: AuthScope = 'read';
    if (name === 'dbm_save') scope = 'write';
    const parsed =
      name === 'dbm_search'
        ? parseSearchArgs(rawArgs)
        : name === 'dbm_read'
          ? parseReadArgs(rawArgs)
          : name === 'dbm_relations'
            ? parseRelationsArgs(rawArgs)
            : name === 'dbm_save'
              ? parseSaveArgs(rawArgs)
              : ({ ok: false, detail: 'unknown_tool' } as { ok: false; detail: string });
    if (!parsed.ok) {
      return errorReply('invalid_arguments', {
        code: 'INVALID_ARGUMENTS',
        message: '参数无效：请按工具 schema 提供字段，不接受路径、企业、空间、权限或会话字段。',
        detail: parsed.detail,
      });
    }

    const meta = reload();
    if (!meta) {
      return errorReply('forbidden', {
        code: 'FORBIDDEN',
        message: '绑定空间身份或路径已改变。',
        detail: 'space_changed',
      });
    }
    const operation = name === 'dbm_save' ? (parsed.value as SaveInput).op : name as Operation;
    const decision = await requireAuth(scope, meta, operation, signal);
    if (!decision.ok) return decision.reply;
    const grant = decision.grant;
    let store: SqliteStore | undefined;
    const invalidated = () => errorReply('forbidden', {
      code: 'FORBIDDEN', message: '本次授权或绑定空间已失效。', detail: 'invalidated',
    });
    try {
      if (!revalidate(grant)) return invalidated();
      store = new SqliteStore(binding.root, {
        readOnly: scope !== 'write', meta, grantValid: () => auth.assert(grant, meta),
      });
      if (!revalidate(grant)) return invalidated();
      if (name === 'dbm_search') {
        const result = store.search(parsed.value as SearchArgs);
        if (!revalidate(grant)) {
          return errorReply('forbidden', { code: 'FORBIDDEN', message: '返回前授予已失效。', detail: 'invalidated' });
        }
        return okReply({ spaceId: meta.spaceId, ...result }, 'ok');
      }
      if (name === 'dbm_read') {
        const { id, version } = parsed.value as ReadArgs;
        const result = store.read(id, version);
        if (!revalidate(grant)) {
          return errorReply('forbidden', { code: 'FORBIDDEN', message: '返回前授予已失效。', detail: 'invalidated' });
        }
        if (!result.ok) return notFoundReply(result.code, version);
        return okReply(
          {
            spaceId: meta.spaceId,
            ...result.record,
            isCurrent: result.isCurrent,
            currentVersion: result.currentVersion,
            relations: result.relations,
          },
          'ok',
          result.record.version,
        );
      }
      if (name === 'dbm_relations') {
        const { id, version, direction } = parsed.value as RelationsArgs;
        const result = store.relations(id, version);
        if (!revalidate(grant)) {
          return errorReply('forbidden', { code: 'FORBIDDEN', message: '返回前授予已失效。', detail: 'invalidated' });
        }
        if (!result.ok) return notFoundReply(result.code, version);
        return okReply(
          {
            spaceId: meta.spaceId,
            id: result.id,
            version: result.version,
            isCurrent: result.isCurrent,
            currentVersion: result.currentVersion,
            ...(direction === 'in' ? {} : { outgoing: result.outgoing }),
            ...(direction === 'out' ? {} : { incoming: result.incoming }),
          },
          'ok',
          result.version,
        );
      }

      // dbm_save
      const guard = (duringCommit: boolean) => {
        if (grant.scope !== 'write' || !revalidate(grant, duringCommit)) throw new AuthorizationRevoked();
      };
      const result = store.save(parsed.value as SaveInput, undefined, () => guard(true), () => guard(false));
      if (!result.ok) {
        if (!revalidate(grant)) return invalidated();
        if (result.code === 'DB_BUSY') {
          return errorReply('db_busy', {
            code: result.code, detail: 'not_committed', committed: false,
            message: '库或提交锁被占用，本次未写入。核实占用已结束后用同一请求号和内容重试。',
          });
        }
        const status =
          result.code === 'VERSION_CONFLICT'
            ? 'version_conflict'
            : result.code === 'REQUEST_ID_CONFLICT'
              ? 'request_conflict'
              : result.code === 'ID_EXISTS'
                ? 'id_exists'
                : result.code === 'RELATION_TARGET_NOT_FOUND'
                  ? 'relation_target_not_found'
                  : result.code === 'NOT_FOUND'
                    ? 'not_found'
                    : result.code === 'READ_ONLY'
                      ? 'read_only'
                      : 'save_failed';
        return errorReply(
          status,
          {
            code: result.code,
            message:
              result.code === 'VERSION_CONFLICT'
                ? '基准版已不是当前版，未写入。请重读当前版后决定如何合并。'
                : result.code === 'REQUEST_ID_CONFLICT'
                  ? '同一 requestId 已用于不同内容，未写入。相同重试须保持内容完全一致。'
                  : result.code === 'ID_EXISTS'
                    ? '该记录 ID 已存在，未覆盖。'
                    : result.code === 'RELATION_TARGET_NOT_FOUND'
                      ? '关系目标记录或版本不存在，本次保存整体未写入。'
                      : '保存未完成，未写入新版本。',
            detail: result.code === 'VERSION_CONFLICT' ? 'base_not_current' : 'not_committed',
            ...(result.currentVersion === undefined ? {} : { currentVersion: result.currentVersion }),
          },
        );
      }
      if (!revalidate(grant)) {
        if (result.replayed) return invalidated();
        return errorReply(
          'revoked_after_commit',
          {
            code: 'REVOKED_AFTER_COMMIT',
            message: '新版本已提交，但返回前授予已失效。请先核实当前状态，不要盲目重试。',
            detail: 'committed',
            committed: true,
          },
        );
      }
      return okReply(
        {
          spaceId: meta.spaceId,
          id: result.id,
          version: result.version,
          replayed: result.replayed,
          writtenAt: result.writtenAt,
        },
        'ok',
        result.version,
      );
    } catch (error) {
      if (error instanceof DatabaseMismatch) return invalidated();
      if (error instanceof AuthorizationRevoked) {
        return errorReply(
          'forbidden',
          {
            code: 'FORBIDDEN',
            message: '提交前授予已失效，本次保存未写入。',
            detail: 'not_committed',
            committed: false,
          },
        );
      }
      if (scope === 'write') return errorReply('unknown', {
        code: 'SAVE_OUTCOME_UNKNOWN', message: '提交结果未知。先查当前状态，重试须使用同一请求标识和相同内容。',
      });
      return errorReply('internal', { code: 'INTERNAL', message: '服务内部错误，未返回原始异常。' });
    } finally {
      store?.close();
    }
  };

  const host: RpcHost = {
    serverName: SERVER_NAME,
    serverVersion: SERVER_VERSION,
    instructions: INSTRUCTIONS,
    toolNames: FORMAL_TOOL_NAMES,
    listTools: () => FORMAL_TOOLS,
    callTool,
  };

  return {
    host,
    close() {
      closed = true;
    },
  };
}

/** 生产入口：只从环境取得绝对目录和预期空间 ID。 */
export function runFormalEntry(env: Record<string, string | undefined> = process.env): void {
  let controller: DbmHost;
  try {
    controller = createDbmHost(env);
  } catch (error) {
    receipt({ event: 'refused', status: error instanceof FormalSetupError ? error.code : 'UNBOUND' });
    process.exitCode = 2;
    return;
  }
  const loaded = loadSpace(env.DBM_MCP_ROOT as string, env.DBM_MCP_SPACE_ID as string);
  if (!loaded.ok) {
    receipt({ event: 'refused', status: loaded.code });
    process.exitCode = 2;
    return;
  }
  receipt({ event: 'bound', status: loaded.meta.mode === 'read-only' ? 'read_only' : 'ok' });
  process.on('exit', () => controller.close());
  serveStdio(controller.host);
}

const isMain =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) runFormalEntry();
