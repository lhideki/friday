import {setImmediate as yieldToServer} from 'node:timers/promises';
import {auditEstimate} from '../agents/audit.ts';
import {estimateWork} from '../agents/manager.ts';
import type {Attachment, Forecast, Plan} from '../contracts/index.ts';
import {isAgentTask} from '../fleet/formation.ts';
import {readyBatch} from '../fleet/scaling.ts';
import {taxonomy} from '../fleet/taxonomy.ts';
import {createRun} from '../runtime/state.ts';
import {initialEstimate} from '../shared/metrics.ts';

// Dry-run the real scheduler. Charge completed batches at their expected cost,
// reserve the next batch at its ceiling, and include the remaining workload.
// No run, provider call, tool, approval or ledger entry is created here.
export function assessPlan(plan: Plan, attachments: Attachment[], budget = plan.config.budget): Forecast {
  const b = plan.budgetEstimate;
  const row: Forecast & {parallel: number; batches: number} = {
    strategy: plan.resolved,
    agents: plan.formation.instances.filter(i => i.addressable).length,
    searches: plan.searches,
    parallel: 0,
    batches: 0,
    expected: b ? initialEstimate(plan) : null,
    initial: b?.initial,
    retry: b?.retry,
    recommended: b?.recommended,
    issue: plan.issues[0]
  };
  if (row.issue || !b) return {...row, status: 'blocked'};
  const s = createRun({...plan, config: {...plan.config, budget}}, '00000000-0000-0000-0000-000000000000', 0);
  const buffer =
    (b.planning?.spent ?? 0) + (b.userReview?.amount ?? 0) + (b.officers ?? []).reduce((n, o) => n + o.ceiling, 0);
  let peak = 0;
  while (s.done.length < plan.tasks.length) {
    const next = readyBatch(s);
    if (!next.length) throw Error('作業の依存関係を確認してください。');
    const pending = plan.tasks.filter(t => !s.done.includes(t.id));
    const quote = estimateWork(s, plan, pending, attachments);
    const check = auditEstimate(s, quote, next, buffer);
    if (check.decision === 'invalid') throw Error('担当別の見積もりと合計額が一致しません。');
    peak = Math.max(peak, check.forecast);
    row.parallel = Math.max(row.parallel, new Set(next.filter(isAgentTask).map(t => t.instance)).size);
    row.batches++;
    for (const task of next) {
      s.done.push(task.id);
      s.cost += task.cost;
      if (task.cost) s.spending[task.instance] = (s.spending[task.instance] ?? 0) + task.cost;
    }
  }
  row.peak = peak;
  row.status = peak > budget ? 'adjust' : b.initial > budget ? 'reserve' : b.recommended > budget ? 'watch' : 'ready';
  return row;
}

// Compare the taxonomy on a single snapshot of observed prices and reliability.
// A cheaper structure can have fewer searchers or lose independent review.
// Keep the requested organization and show those alternatives explicitly.
export async function compareStrategies(
  selected: Plan,
  build: (strategy: string) => Plan,
  attachments: Attachment[],
  cancelled = () => false
) {
  const order = [
    selected.resolved,
    ...Object.keys(taxonomy.structures).filter(
      id => id !== selected.resolved && taxonomy.structures[id].stage === 'runtime'
    )
  ];
  const rows = [];
  for (const id of order) {
    await yieldToServer();
    if (cancelled()) return;
    const candidate = id === selected.resolved ? selected : build(id);
    rows.push(assessPlan(candidate, attachments, selected.config.budget));
  }
  const [current, ...others] = rows;
  const rank: Record<string, number> = {ready: 0, watch: 1, reserve: 2, adjust: 3, blocked: 4};
  others.sort(
    (a, b) =>
      rank[a.status ?? 'blocked'] - rank[b.status ?? 'blocked'] ||
      b.searches - a.searches ||
      (a.recommended ?? Infinity) - (b.recommended ?? Infinity) ||
      (b.parallel ?? 0) - (a.parallel ?? 0) ||
      (a.batches ?? 0) - (b.batches ?? 0)
  );
  const measured = selected.tasks.filter(t => t.ranking?.some(r => r.id === t.model && r.stats?.metered)).length;
  selected.comparison = {
    rows: [current, ...others],
    measured,
    generations: selected.tasks.filter(t => t.quality).length
  };
  return selected;
}
