/**
 * 阶段一只读数据契约。对应 V2.0 §7.1 最小经营记录：
 * 标题、类别、使用状态、正文，以及服务维护的标识、版本、写入时间和来源身份。
 * 字段以 string/number 表达，不预建行业字段（V2.0 §8.3、附录 B 第 99 项）。
 */
export interface RecordView {
  id: string;
  version: number;
  title: string;
  category: string;
  status: string;
  body: string;
  source: { kind: 'synthetic'; ref: string };
  writtenAt: string;
}

export type ReadFailure = 'NOT_FOUND' | 'VERSION_NOT_FOUND';

export type ReadResult =
  | { ok: true; record: RecordView; isCurrent: boolean; currentVersion: number }
  | { ok: false; code: ReadFailure };

/**
 * 可替换的只读读接口。阶段一由启动时加载到内存的合成包实现；
 * 之后换事务存储时只需提供同签名实现，工具层与协议层不变。
 */
export interface ReadOnlyRecordStore {
  readonly spaceId: string;
  read(id: string, version?: number): ReadResult;
}

export type LoadResult =
  | { ok: true; store: ReadOnlyRecordStore }
  | { ok: false; code: string };
