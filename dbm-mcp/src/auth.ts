/** 单次确认，不以进程、环境或调用方自报的会话标识推定授权。 */
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { SpaceMeta } from './space.ts';

export type AuthScope = 'read' | 'write';
export type ConfirmResult = AuthScope | 'denied' | 'cancelled' | 'timeout' | 'error';
const OPERATIONS = {
  dbm_search: '仅查 · 搜索',
  dbm_read: '仅查 · 读取',
  dbm_relations: '仅查 · 查询关系',
  create: '维护 dbm_save · 新建',
  revise: '维护 dbm_save · 修订',
  invalidate: '维护 dbm_save · 失效',
  limit: '维护 dbm_save · 限用',
  add_evidence: '维护 dbm_save · 补证',
  export: '允许导出全部记录与关系到本机',
  backup: '允许备份整个模型库到本机',
  restore: '允许恢复备份到空目录，副本只读',
  verify: '仅查 · 核验模型库',
} as const;
export type Operation = keyof typeof OPERATIONS;

export interface ConfirmRequest {
  spaceId: string;
  enterpriseId: string;
  action: AuthScope;
  operation: Operation;
  deadline: string;
  signal?: AbortSignal;
}

export interface Authorizer {
  confirm(request: ConfirmRequest): Promise<ConfirmResult>;
}

export interface Grant {
  scope: AuthScope;
  expiresAt: number;
  identity: string;
  signal?: AbortSignal;
}

export type AuthFailure = 'DENIED' | 'TIMEOUT' | 'UNAVAILABLE';
const READ_TTL_MS = 30 * 60 * 1000;
const WRITE_TTL_MS = 15 * 60 * 1000;
const SCRIPT = fileURLToPath(new URL('./confirm.applescript', import.meta.url));

/** 仅传入已校验的展示值，不继承调用进程的环境。 */
export class MacDialogAuthorizer implements Authorizer {
  confirm(request: ConfirmRequest): Promise<ConfirmResult> {
    const env = {
      DBM_ASK_SPACE: request.spaceId,
      DBM_ASK_ENTERPRISE: request.enterpriseId,
      DBM_ASK_ACTION: OPERATIONS[request.operation] + ' (' + request.operation + ')',
      DBM_ASK_DEADLINE: request.deadline,
      DBM_ASK_SCOPE: request.action,
    };
    return new Promise((resolve) => {
      execFile('/usr/bin/osascript', [SCRIPT],
        { env, timeout: 130_000, encoding: 'utf8', signal: request.signal },
        (error, stdout) => {
          if (error) {
            resolve(error.killed || error.signal ? 'timeout' : 'error');
            return;
          }
          const button = String(stdout).trim();
          if (button === '仅查') resolve('read');
          else if (button === '允许维护') resolve('write');
          else if (button === 'TIMEOUT') resolve('timeout');
          else resolve('denied');
        });
    });
  }
}

export class AuthManager {
  private readonly authorizer: Authorizer;
  private readonly now: () => number;

  constructor(options: { authorizer: Authorizer; now?: () => number }) {
    this.authorizer = options.authorizer;
    this.now = options.now ?? Date.now;
  }

  assert(grant: Grant, meta: SpaceMeta): boolean {
    return !grant.signal?.aborted && this.now() < grant.expiresAt && grant.identity === JSON.stringify(meta);
  }

  async authorize(
    scope: AuthScope,
    meta: SpaceMeta,
    reload: () => SpaceMeta | null,
    operation: Operation = scope === 'read' ? 'dbm_read' : 'revise',
    signal?: AbortSignal,
  ): Promise<{ ok: true; grant: Grant } | { ok: false; code: AuthFailure }> {
    if (signal?.aborted) return { ok: false, code: 'DENIED' };
    const grant: Grant = {
      scope, signal, identity: JSON.stringify(meta),
      expiresAt: this.now() + (scope === 'write' ? WRITE_TTL_MS : READ_TTL_MS),
    };
    let result: ConfirmResult;
    try {
      result = await this.authorizer.confirm({
        spaceId: meta.spaceId, enterpriseId: meta.enterpriseId, action: scope,
        operation, signal, deadline: new Date(grant.expiresAt).toISOString(),
      });
    } catch {
      return { ok: false, code: 'UNAVAILABLE' };
    }
    if (result === 'timeout' || this.now() >= grant.expiresAt) return { ok: false, code: 'TIMEOUT' };
    if (result === 'error') return { ok: false, code: 'UNAVAILABLE' };
    if (result !== scope) return { ok: false, code: 'DENIED' };
    const fresh = reload();
    if (!fresh || !this.assert(grant, fresh)) return { ok: false, code: 'DENIED' };
    return { ok: true, grant };
  }
}
