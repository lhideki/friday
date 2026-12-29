import {existsSync, mkdirSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import type {Artifacts, Attachment, Files, Run, RunEvent, RunSummary, Snapshot} from '../contracts/index.ts';
import {artifactName} from '../shared/artifact-name.ts';
import {reportAtSequence} from './report-checkpoint.ts';
import {syncQuestions} from './consultation-ledger.ts';
import {artifactBody, readJson, transaction} from './sqlite.ts';
import {initToolLibrary, removeToolHistory} from './tool-history.ts';

export const terminal = ['completed', 'cancelled', 'blocked', 'failed', 'limit'];

export class RunStore {
  readonly db: DatabaseSync;
  readonly active: ReadonlyMap<string, Run>;

  constructor(dir: string, active: ReadonlyMap<string, Run>) {
    this.active = active;
    if (dir !== ':memory:') mkdirSync(dir, {recursive: true, mode: 0o700});
    this.db = new DatabaseSync(dir === ':memory:' ? dir : dir + '/runs.sqlite');
    this.db.exec(`
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mission_inputs (run TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS excluded_imports (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS events (run TEXT, seq INTEGER, data TEXT NOT NULL, PRIMARY KEY(run, seq));
      CREATE TABLE IF NOT EXISTS questions (id INTEGER PRIMARY KEY, run TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS by_checkpoint ON questions(run,seq,id);
      CREATE TABLE IF NOT EXISTS consultations (id TEXT PRIMARY KEY, scope TEXT NOT NULL, run TEXT,
        amount INTEGER NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS by_scope ON consultations(scope);
      CREATE INDEX IF NOT EXISTS by_run ON consultations(run);
      CREATE TABLE IF NOT EXISTS artifacts (run TEXT, rev INTEGER, iteration INTEGER, name TEXT, body TEXT NOT NULL,
        PRIMARY KEY(run,rev,iteration,name));
    `);
    initToolLibrary(this.db);
  }

  interrupted() {
    const rows = this.db
      .prepare("SELECT state FROM runs WHERE json_extract(state,'$.status') IN ('running','pausing')")
      .all();
    return rows.map(row => readJson<Run>(row.state));
  }
  list(all = false): RunSummary[] {
    return this.db
      .prepare(
        `SELECT id, json_extract(state,'$.plan.config.mission') AS mission,
      json_extract(state,'$.status') AS status, json_extract(state,'$.started') AS started,
      json_extract(state,'$.plan.catalog.live') AS live, json_extract(state,'$.plan.resolved') AS strategy,
      json_extract(state,'$.plan.local') AS local,
      json_extract(state,'$.cost')+coalesce((SELECT sum(json_extract(c.data,'$.cost')) FROM consultations c
        WHERE c.run=runs.id AND c.scope='question:'||runs.id),0) AS cost, json_extract(state,'$.plan.config.budget') AS budget
      FROM runs ORDER BY rowid DESC LIMIT ?`
      )
      .all(all ? -1 : 50)
      .map(row => ({
        id: String(row.id),
        status: String(row.status),
        mission: String(row.mission),
        started: Number(row.started),
        strategy: String(row.strategy),
        cost: Number(row.cost),
        budget: Number(row.budget),
        live: !!row.live,
        local: !!row.local,
        deletable: terminal.includes(String(row.status)) && !this.active.has(String(row.id))
      }));
  }
  state(id: string): Run {
    const row = this.db.prepare('SELECT state FROM runs WHERE id=?').get(id);
    if (!row) throw Object.assign(Error('実行が見つかりません'), {status: 404});
    const state = readJson<Run>(row.state);
    // Consultations can finish after the last mission event. Keep the
    // current ledger separate from the amounts frozen at that checkpoint.
    if (state.status === 'paused' || state.status === 'cancelled') syncQuestions(this.db, state);
    return state;
  }
  deleteRun(id: string) {
    return this.deleteRuns([id]);
  }
  deleteRuns(ids: string[]) {
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      new Set(ids).size !== ids.length ||
      ids.some(id => typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id))
    )
      throw Error('削除対象の実行 ID を確認してください');
    transaction(this.db, () => {
      const find = this.db.prepare("SELECT json_extract(state,'$.status') AS status FROM runs WHERE id=?");
      for (const id of ids) {
        const row = find.get(id);
        if (!row) throw Object.assign(Error('削除対象が変わりました。一覧を開き直してください'), {status: 404});
        if (this.db.prepare("SELECT 1 FROM consultations WHERE run=? AND state='pending'").get(id))
          throw Object.assign(Error('回答を作成中の履歴は削除できません。'), {status: 409});
        if (this.active.has(id) || !terminal.includes(String(row.status)))
          throw Object.assign(Error('実行中・一時停止中の履歴は削除できません'), {status: 409});
      }
      // Keep only the ID so an imported CLI example stays out after restart.
      const statements = [
        this.db.prepare('INSERT OR IGNORE INTO excluded_imports VALUES (?)'),
        this.db.prepare('DELETE FROM mission_inputs WHERE run=?'),
        this.db.prepare('DELETE FROM questions WHERE run=?'),
        this.db.prepare('DELETE FROM consultations WHERE run=?'),
        this.db.prepare('DELETE FROM artifacts WHERE run=?'),
        this.db.prepare('DELETE FROM events WHERE run=?'),
        this.db.prepare('DELETE FROM runs WHERE id=?')
      ];
      for (const id of ids) {
        removeToolHistory(this.db, id);
        for (const statement of statements) statement.run(id);
      }
    });
  }
  read(id: string, after = 0): Snapshot {
    const state = this.state(id);
    delete state.artifactFacts;
    delete state.criteriaFacts;
    const events = this.db
      .prepare('SELECT data FROM events WHERE run=? AND seq>? ORDER BY seq')
      .all(id, after)
      .map(e => readJson<RunEvent>(e.data));
    return {state, events};
  }
  report(id: string, at?: number) {
    return reportAtSequence(this.db, id, at);
  }

  // Unlike files(), completion cannot inherit tests from an earlier attempt.
  // Match the exact event and its saved test file to the current
  // checkpoint, including reviewer checks which are only in the event.
  matchesVerification(s: Run) {
    const seq = Number(s.results.T5?.slice(s.id.length + 1));
    if (
      !s.done.includes('T5') ||
      !Number.isSafeInteger(seq) ||
      seq < 1 ||
      seq > s.seq ||
      s.results.T5 !== s.id + '-' + seq
    )
      return false;
    const row = this.db
      .prepare(
        `SELECT e.data, a.body FROM events e JOIN artifacts a ON a.run=e.run
        WHERE e.run=? AND e.seq=? AND a.rev=? AND a.iteration=? AND a.name='tests.json'`
      )
      .get(s.id, seq, s.rev, s.iteration);
    if (!row) return false;
    try {
      const event = readJson<RunEvent>(row.data);
      const expected = JSON.stringify(s.reports);
      return (
        event.type === 'finish' &&
        event.task === 'T5' &&
        event.run_id === s.id &&
        event.event_id === s.results.T5 &&
        event.seq === seq &&
        event.rev === s.rev &&
        event.iteration === s.iteration &&
        event.files?.includes('tests.json') === true &&
        JSON.stringify(event.reports) === expected &&
        JSON.stringify(readJson(row.body)) === expected &&
        JSON.stringify(event.userChecks) === JSON.stringify(s.userChecks)
      );
    } catch {
      return false;
    }
  }

  files(id: string, rev: number, iteration: number): Artifacts;
  files(id: string, rev: number, iteration: number, textOnly: true): Files;
  files(id: string, rev: number, iteration: number, textOnly = false): Artifacts {
    // A rejected version remains inspectable at its own checkpoint but
    // cannot supply inputs to any later attempt.
    const files: Artifacts = Object.fromEntries(
      this.db
        .prepare(
          `SELECT name,body FROM artifacts WHERE run=? AND rev=? AND iteration<=?
      AND (iteration=? OR (name NOT LIKE '%.png' AND iteration NOT IN (
        SELECT json_extract(data,'$.quality.iteration') FROM events WHERE run=? AND json_extract(data,'$.rev')=?
        AND json_extract(data,'$.discardAfter') IS NOT NULL AND json_extract(data,'$.quality.iteration') IS NOT NULL
      ))) ORDER BY iteration`
        )
        .all(id, rev, iteration, iteration, id, rev)
        .flatMap(row => {
          const name = row.name,
            body = artifactBody(row.body);
          if (typeof name !== 'string') throw new Error('成果物のデータ形式が不正です。');
          return textOnly && typeof body !== 'string' ? [] : [[name, body] as const];
        })
    );
    // Keep only the fixed, inert slot in SQLite. The exported name never
    // comes from a model-supplied path, including when replaying history.
    if (!textOnly && typeof files['artifact.txt'] === 'string' && typeof files['spec.json'] === 'string') {
      files[artifactName(JSON.parse(files['spec.json']).extension)] = files['artifact.txt'];
      delete files['artifact.txt'];
    }
    return files;
  }
  // Keep reference material out of plan snapshots, events and audit downloads.
  inputs(id: string): Attachment[] {
    const row = this.db.prepare('SELECT data FROM mission_inputs WHERE run=?').get(id);
    return row ? readJson<Attachment[]>(row.data) : [];
  }

  // Settlement, the event and its artifacts must be visible together.
  save(s: Run, event: RunEvent, files: Artifacts, attachments: Attachment[], scope?: string) {
    transaction(this.db, () => {
      if (
        scope &&
        this.db
          .prepare("UPDATE consultations SET run=? WHERE scope=? AND run IS NULL AND state='settled'")
          .run(s.id, scope).changes !== s.plan.config.planning?.count
      )
        throw Object.assign(Error('推定の利用状況が変わりました。見積もりを再確認してください。'), {status: 409});
      if (terminal.includes(s.status)) this.db.prepare('DELETE FROM mission_inputs WHERE run=?').run(s.id);
      else if (attachments.length)
        this.db.prepare('INSERT INTO mission_inputs VALUES (?,?)').run(s.id, JSON.stringify(attachments));
      for (const [name, body] of Object.entries(files))
        this.db.prepare('INSERT INTO artifacts VALUES(?,?,?,?,?)').run(s.id, s.rev, s.iteration, name, body);
      this.db.prepare('INSERT INTO events VALUES(?,?,?)').run(s.id, event.seq, JSON.stringify(event));
      this.db.prepare('INSERT OR REPLACE INTO runs VALUES(?,?)').run(s.id, JSON.stringify(s));
    });
  }
}

export function importExamples(runtime: {db: DatabaseSync}, dbPath = '.friday/cli/runs.sqlite') {
  if (!existsSync(dbPath)) return;
  const source = new DatabaseSync(dbPath, {readOnly: true});
  try {
    for (const {id, state} of source.prepare('SELECT * FROM runs ORDER BY rowid').all()) {
      if (
        readJson<Run>(state).status !== 'completed' ||
        runtime.db.prepare('SELECT 1 FROM runs WHERE id=?').get(id) ||
        runtime.db.prepare('SELECT 1 FROM excluded_imports WHERE id=?').get(id)
      )
        continue;
      transaction(runtime.db, () => {
        runtime.db.prepare('INSERT INTO runs VALUES (?,?)').run(id, state);
        for (const row of source.prepare('SELECT * FROM events WHERE run=?').all(id))
          runtime.db.prepare('INSERT INTO events VALUES (?,?,?)').run(id, row.seq, row.data);
        for (const row of source.prepare('SELECT * FROM artifacts WHERE run=?').all(id))
          runtime.db
            .prepare('INSERT INTO artifacts VALUES (?,?,?,?,?)')
            .run(id, row.rev, row.iteration, row.name, row.body);
      });
    }
  } finally {
    source.close();
  }
}
