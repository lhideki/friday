import {existsSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';

// CLI and dashboard history are independent. Read them without opening the
// runtime, recovering incomplete jobs or loading model credentials.
export function findHistory<T>(read: (db: DatabaseSync) => T | undefined): T | undefined {
  for (const path of ['.friday/runs.sqlite', '.friday/cli/runs.sqlite']) {
    if (!existsSync(path)) continue;
    const db = new DatabaseSync(path, {readOnly: true});
    try {
      const entry = read(db);
      if (entry) return entry;
    } finally {
      db.close();
    }
  }
  return undefined;
}
