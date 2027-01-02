import type { ReadOnlyRecordStore, ReadResult, RecordView } from './types.ts';

export function recordKey(id: string, version: number): string {
  return `${id}@${version}`;
}

/** 内存只读存储：按 (id, version) 精确取版，按 id 记录最高版本为当前版。 */
export class MemoryRecordStore implements ReadOnlyRecordStore {
  readonly spaceId: string;
  private readonly byKey: Map<string, RecordView> = new Map();
  private readonly current: Map<string, number> = new Map();

  constructor(spaceId: string, records: readonly RecordView[]) {
    this.spaceId = spaceId;
    for (const r of records) {
      const key = recordKey(r.id, r.version);
      if (this.byKey.has(key)) throw new Error('AMBIGUOUS_RECORD');
      this.byKey.set(key, r);
      const cur = this.current.get(r.id);
      if (cur === undefined || r.version > cur) this.current.set(r.id, r.version);
    }
  }

  read(id: string, version?: number): ReadResult {
    const currentVersion = this.current.get(id);
    if (currentVersion === undefined) return { ok: false, code: 'NOT_FOUND' };
    const target = version ?? currentVersion;
    const record = this.byKey.get(recordKey(id, target));
    if (!record) return { ok: false, code: 'VERSION_NOT_FOUND' };
    return { ok: true, record, isCurrent: target === currentVersion, currentVersion };
  }
}
