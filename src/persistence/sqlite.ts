import type {DatabaseSync, SQLOutputValue} from 'node:sqlite';

export function readJson<T>(value: SQLOutputValue | undefined): T {
  if (typeof value !== 'string') throw Error('履歴に必要なデータがありません。');
  return JSON.parse(value);
}

export function transaction<T>(db: DatabaseSync, write: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = write();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function artifactBody(value: SQLOutputValue | undefined) {
  if (typeof value !== 'string' && !(value instanceof Uint8Array)) throw Error('成果物のデータ形式が不正です。');
  return value;
}
