/** 单一私有目录。所有目标均须规范绝对路径，含断链的任何一级都拒绝。 */
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync } from 'node:fs';
import path from 'node:path';

export function hasNoSymlinkComponents(target: string): boolean {
  if (!path.isAbsolute(target) || target !== path.resolve(target)) return false;
  let current = path.parse(target).root;
  try {
    for (const part of target.slice(current.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      if (lstatSync(current).isSymbolicLink()) return false;
    }
    return realpathSync(target) === target;
  } catch {
    return false;
  }
}

export function privateDir(dir: string): boolean {
  if (!hasNoSymlinkComponents(dir)) return false;
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  return !!stat && stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
}

export function privateFile(file: string, maxBytes: number): boolean {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  return !!stat && stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.()
    && (stat.mode & 0o077) === 0 && stat.size <= maxBytes;
}

export function fileId(file: string): string {
  const stat = lstatSync(file, { bigint: true });
  return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
}

export function safeDatabase(dir: string, duringCommit = false): boolean {
  const file = path.join(dir, 'dbm.sqlite');
  if (!privateDir(dir) || !privateFile(file, 1024 ** 3)) return false;
  for (const suffix of ['-journal', '-wal', '-shm']) {
    if (!lstatSync(file + suffix, { throwIfNoEntry: false })) continue;
    // 只允许本次事务已建立的普通回滚日志，启动及开库前禁止任何伴随文件。
    if (!duringCommit || suffix !== '-journal' || !privateFile(file + suffix, 2 * 1024 ** 3)) return false;
  }
  return true;
}

/** 预检空目标，不创建也不覆盖。空目录身份在等待本机确认期间须保持不变。 */
export function emptyTargetId(dir: string): string {
  const parent = path.dirname(dir);
  if (dir !== path.resolve(dir) || !hasNoSymlinkComponents(parent)) throw new Error('OUT_INVALID');
  const key = fileId(parent);
  if (!lstatSync(dir, { throwIfNoEntry: false })) return key + ':new';
  if (!privateDir(dir) || readdirSync(dir).length) throw new Error('OUT_NOT_EMPTY');
  return key + ':' + fileId(dir);
}

export function prepareEmptyTarget(dir: string, expected: string): void {
  if (emptyTargetId(dir) !== expected) throw new Error('OUT_CHANGED');
  if (expected.endsWith(':new')) mkdirSync(dir, { mode: 0o700 });
  if (!privateDir(dir) || readdirSync(dir).length) throw new Error('OUT_INVALID');
}

/** 空目录的排他创建在进程间串行化撤权和提交。已有占用（含残留、链接）不接管。 */
export function withCommitLock<T>(root: string, action: () => T): T | null {
  if (!privateDir(root)) throw new Error('ROOT_INVALID');
  const lock = path.join(root, '.dbm-commit.lock');
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw error;
  }
  const owned = fileId(lock);
  try {
    return action();
  } finally {
    // 只移除本次操作创建、未被调换的空目录，不递归也不强制清理。
    if (privateDir(lock) && fileId(lock) === owned) rmdirSync(lock);
  }
}
