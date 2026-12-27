import type {Metrics, Plan, Report, RunEvent} from '../contracts/index.ts';

// Older reports may refer to the retired adapter transport.
export const apiNames: Readonly<Record<string, string>> = {
  decisions: 'Decisions API',
  responses: 'Responses API',
  chat: 'Chat Completions',
  adapter: 'Adapter'
};

// Shared by the live replay and the immutable Reporter checkpoint. The
// browser can also reconstruct these data from older event streams.
export function addMetric(data: Metrics, event: RunEvent, plan: Plan) {
  if (event.type === 'plan' && plan.config?.planning?.spent) {
    data.roles = [{role: 'Manager', cost: plan.config.planning.spent}];
    data.costs = [[event.seq, plan.config.planning.spent]];
  }
  if (event.type === 'usage' && event.model !== 'code') {
    const t = plan.tasks.find(item => item.id === event.task);
    const role = t?.primaryRole ?? t?.role ?? event.role ?? 'その他';
    const rows = (data.roles ??= []);
    const row = rows.find(r => r.role === role);
    if (row) row.cost += event.cost ?? 0;
    else rows.push({role, cost: event.cost ?? 0});
    (data.costs ??= []).push([event.seq, event.total]);
  }
  if (!data.tests || data.rev !== event.rev) {
    data.rev = event.rev;
    data.tests = [];
  }
  if (event.type === 'finish' && event.task === 'T5') {
    const checks = [...(event.reports ?? []), ...(event.userChecks ?? [])];
    data.tests.push({
      seq: event.seq,
      iteration: event.iteration,
      total: checks.length,
      passed: checks.filter(c => c.ok).length
    });
  }
  if (event.discardAfter) for (const test of data.tests) if (test.seq > event.discardAfter) test.reverted = true;
  return data;
}

export function replayMetrics(events: RunEvent[]): Metrics {
  let plan;
  const data: Metrics = {};
  for (const event of events) {
    if (event.definition) plan = event.definition;
    if (plan) addMetric(data, event, plan);
  }
  return data;
}

export const money = (n: number) => '$' + (n / 1e6).toFixed(6);
export const percent = (n: number, total: number) =>
  total ? ((n / total) * 100).toLocaleString('ja-JP', {maximumFractionDigits: 2}) + '%' : '—';
export function initialEstimate(plan: Plan) {
  const quote = plan.budgetEstimate;
  // A manually reduced cap can leave jobs unassigned. Their absence does
  // not make them free. Use the Manager's original complete quote then.
  const estimate =
    quote?.calls && plan.tasks.some(t => t.quality && !t.model)
      ? Object.values(quote.calls)
          .flat()
          .reduce((n, call) => n + call.expected, 0)
      : plan.estimate;
  return (
    estimate +
    (plan.tasks.some(t => t.role === 'UserReviewer') ? 0 : (quote?.userReview?.estimate ?? 0)) +
    (quote?.officers ?? []).reduce((n, o) => n + o.expected, 0) +
    (quote?.planning?.spent ?? 0)
  );
}

export function ratingRows(report: Report) {
  const history = report.observer.improvements ?? [];
  return (report.brief?.ratings ?? []).map(r => {
    const first = history.find(h => h.accepted && Object.hasOwn(h.before, r.aspect));
    return {...r, before: first?.before[r.aspect]};
  });
}
