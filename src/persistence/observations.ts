import {DatabaseSync} from 'node:sqlite';
import {z} from 'zod';
import type {CallMeta, Catalog, Observation, Run, Task, Usage} from '../contracts/index.ts';

// Rows from before model routing have null values for API, system and effort.
const observation = z.object({
  agent: z.string(),
  cap: z.string(),
  model: z.string(),
  api: z.string().nullable(),
  system: z.string().nullable(),
  effort: z.string().nullable(),
  count: z.number(),
  passed: z.number(),
  avgMs: z.number().nullable(),
  input: z.number().nullable(),
  output: z.number().nullable(),
  cached: z.number().nullable(),
  write: z.number().nullable(),
  cost: z.number().nullable(),
  metered: z.number(),
  retries: z.number(),
  last: z.number()
});

// A single observation per model invocation. Browser verification can revise
// the provisional result without adding another sample or charging twice.
export class Observations {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS calls (
        run TEXT, batch INTEGER, agent TEXT, task TEXT, cap TEXT, source TEXT, version TEXT,
        model TEXT, ms INTEGER, passed INTEGER, input INTEGER, output INTEGER, cached INTEGER,
        writes INTEGER, cost INTEGER, retry INTEGER, checked INTEGER,
        PRIMARY KEY(run,batch,task)
      );
      CREATE INDEX IF NOT EXISTS by_model ON calls(source,version,agent,cap,model,checked);
    `);
    const columns = this.db
      .prepare('PRAGMA table_info(calls)')
      .all()
      .map(c => c.name);
    for (const column of ['system', 'effort', 'api'])
      if (!columns.includes(column)) this.db.exec('ALTER TABLE calls ADD COLUMN ' + column + ' TEXT');
  }
  add(
    s: {id: string; plan: {catalog: Catalog}; iteration: number; refinement?: unknown},
    t: Pick<Task, 'id' | 'agent' | 'cap' | 'model' | 'system'> & {
      purpose?: string;
      api?: string;
      effort?: string | null;
    },
    batch: number,
    ms: number,
    passed: number | null,
    usage?: Usage
  ) {
    const {catalog} = s.plan;
    // Earlier databases key a sample by run, batch and task. Keep the
    // original generation key for verification and give the decision its own.
    const key = t.purpose === 'decision' ? t.id + '/decision' : t.id;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO calls
      (run,batch,agent,task,cap,source,version,model,ms,passed,input,output,cached,writes,cost,retry,checked,system,effort,api)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        s.id,
        batch,
        t.agent,
        key,
        t.cap,
        catalog.source,
        catalog.version ?? null,
        t.model,
        ms,
        passed,
        usage?.input ?? null,
        usage?.output ?? null,
        usage?.cached ?? null,
        usage?.write ?? null,
        usage?.cost ?? null,
        Number(s.iteration > 1 && !s.refinement),
        Date.now(),
        t.system ?? null,
        t.effort ?? null,
        t.api ?? null
      );
  }
  // Each advisory operation is independent of delivery retries. Retain the
  // metering and validation result only, never the question or evidence.
  language(id: string, catalog: Catalog, batch: number, usage: (Usage & CallMeta)[], accepted: boolean) {
    const s = {id, plan: {catalog}, iteration: 1};
    for (const row of usage) {
      const task = {...row, id: row.task, cap: 'role.' + row.task.toLowerCase()};
      const ok = row.purpose === 'decision' ? row.assessment?.status === 'ok' : accepted;
      this.add(s, task, batch, row.latencyMs, Number(ok), row);
    }
  }
  verify(s: Run, reports: {target?: string; ok: boolean}[]) {
    if (!reports.length) return;
    for (const id of new Set(reports.map(r => r.target))) {
      if (!id || !Number.isSafeInteger(s.batches[id])) continue;
      const failed = reports.some(r => !r.ok && r.target === id);
      this.db
        .prepare('UPDATE calls SET passed=? WHERE run=? AND batch=? AND task=? AND passed IS NULL')
        .run(Number(!failed), s.id, s.batches[id], id);
    }
  }
  history(catalog: Catalog): Observation[] {
    if (!catalog.live) return [];
    const models = new Set(catalog.models.map(model => model.id));
    // Rank completed attempts before joining the optional shell meter. Older
    // databases marked the intermediate call as passed. It must contribute
    // neither a vote nor a slot in the most recent 20 results.
    return this.db
      .prepare(
        `
      WITH ranked AS (
        SELECT *,row_number() OVER (PARTITION BY agent,cap,model,api,system,effort ORDER BY checked DESC,rowid DESC) AS n
        FROM calls WHERE source=? AND version=? AND passed IS NOT NULL AND task NOT GLOB '*/shell'
      )
      SELECT r.agent,r.cap,r.model,r.api,r.system,r.effort,count(*) AS count,sum(r.passed) AS passed,
        round(avg(r.ms+coalesce(p.ms,0))) AS avgMs,
        round(avg(r.input+coalesce(p.input,0))) AS input,round(avg(r.output+coalesce(p.output,0))) AS output,
        avg(r.cached+coalesce(p.cached,0)) AS cached,avg(r.writes+coalesce(p.writes,0)) AS "write",
        sum(coalesce(r.cost+coalesce(p.cost,0),p.cost)) AS cost,
        count(r.cost) AS metered,sum(r.retry) AS retries,max(r.checked) AS last
      FROM ranked r LEFT JOIN calls p ON p.run=r.run AND p.batch=r.batch AND p.task=r.task||'/shell'
      WHERE r.n<=20 GROUP BY r.agent,r.cap,r.model,r.api,r.system,r.effort
    `
      )
      .all(catalog.source, catalog.version ?? null)
      .filter(row => typeof row.model === 'string' && models.has(row.model))
      .map(row => observation.parse(row));
  }
  close() {
    this.db.close();
  }
}
