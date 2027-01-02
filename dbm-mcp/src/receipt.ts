/**
 * 最小操作回执，仅写 stderr，stdout 只留 JSON-RPC。
 * 字段限于：时间、请求序号、事件、工具名、结果状态、合成版本。
 * 不记录原始输入、记录 ID、正文、路径、过程或账户信息。
 */
export type Receipt =
  | { event: 'bound' | 'refused'; status: string }
  | { event: 'listed'; tools: string[] }
  | { event: 'called'; tool: string; status: string; version?: number };

let seq = 0;

export function receipt(entry: Receipt): void {
  seq += 1;
  const line = { t: new Date().toISOString(), seq, ...entry };
  process.stderr.write(JSON.stringify(line) + '\n');
}
