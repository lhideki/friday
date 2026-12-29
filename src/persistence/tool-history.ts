import type {DatabaseSync} from 'node:sqlite';

// Source belongs to a version, never to the plan, event log or answer files.
// A run may use only versions explicitly issued to its own revision.
export function initToolLibrary(db: DatabaseSync) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS tool_drafts (' +
      'run TEXT NOT NULL,rev INTEGER NOT NULL, iteration INTEGER NOT NULL, task TEXT NOT NULL, contract TEXT NOT NULL,' +
      'command TEXT NOT NULL, hash TEXT NOT NULL, cached TEXT, PRIMARY KEY(run,rev,iteration,task));' +
      'CREATE TABLE IF NOT EXISTS tool_versions (' +
      'id TEXT PRIMARY KEY, name TEXT NOT NULL, version INTEGER NOT NULL, contract TEXT NOT NULL,' +
      'parent TEXT, source TEXT NOT NULL, examples TEXT NOT NULL, passed INTEGER NOT NULL, UNIQUE(name, version));' +
      'CREATE INDEX IF NOT EXISTS tools_by_contract ON tool_versions(contract, passed);' +
      'CREATE TABLE IF NOT EXISTS tool_history (' +
      'run TEXT NOT NULL, rev INTEGER NOT NULL, iteration INTEGER NOT NULL, task TEXT NOT NULL,' +
      'actor TEXT NOT NULL, action TEXT NOT NULL, version_id TEXT NOT NULL, feedback TEXT);' +
      'CREATE INDEX IF NOT EXISTS issued_tools ON tool_history(run,rev,version_id);' +
      'CREATE INDEX IF NOT EXISTS tool_references ON tool_history(version_id)'
  );
}

// Called inside the same transaction as deletion of mission history.
export function removeToolHistory(db: DatabaseSync, run: string) {
  db.prepare('DELETE FROM tool_drafts WHERE run=?').run(run);
  db.prepare('DELETE FROM tool_history WHERE run=?').run(run);
  db.exec('DELETE FROM tool_versions WHERE NOT EXISTS (SELECT 1 FROM tool_history WHERE version_id=tool_versions.id)');
}
