/**
 * 阶段一合成夹具入口：仅只读 dbm_read，绑定单一合成空间。
 * 正式个人试用入口见 src/formal.ts；两者共用已实测的 stdio 协商循环。
 */
import { loadSyntheticPack, parseBinding } from './pack.ts';
import { receipt } from './receipt.ts';
import { serveStdio } from './rpc.ts';
import { TOOLS, TOOL_NAME, callDbmRead } from './tools.ts';
import type { ReadOnlyRecordStore } from './types.ts';

const SERVER_NAME = 'dbm-mcp';
const SERVER_VERSION = '0.1.0';
const INSTRUCTIONS =
  '只读访问启动方已绑定的单一合成空间。dbm_read 按稳定 ID 取准确版本；省略 version 取当前版，并标明是否仍为当前版。' +
  '未找到不等于其他空间或原端存在。本服务不提供搜索、保存、关系查询或任何写入。';

function refuse(code: string): void {
  receipt({ event: 'refused', status: code });
  process.exitCode = 2;
}

function main(): void {
  const binding = parseBinding(process.env);
  if (!binding) {
    refuse('UNBOUND');
    return;
  }
  const loaded = loadSyntheticPack(binding.path, binding.spaceId);
  if (!loaded.ok) {
    refuse(loaded.code);
    return;
  }
  receipt({ event: 'bound', status: 'ok' });
  const store: ReadOnlyRecordStore = loaded.store;
  serveStdio({
    serverName: SERVER_NAME,
    serverVersion: SERVER_VERSION,
    instructions: INSTRUCTIONS,
    toolNames: [TOOL_NAME],
    listTools: () => TOOLS,
    callTool: (_name, args) => {
      const outcome = callDbmRead(store, args);
      return {
        text: outcome.text,
        isError: !outcome.ok,
        receiptStatus: outcome.status,
        ...(outcome.ok ? { version: outcome.version } : {}),
      };
    },
  });
}

main();
