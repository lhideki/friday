import type {
  Allocation,
  Attachment,
  ManagerReport,
  Observation,
  Plan,
  ReportSources,
  Run,
  Task,
  WorkEstimate
} from '../contracts/index.ts';
import {readyBatch} from '../fleet/scaling.ts';
import {limitOutputEffort} from '../models/agent-models.ts';
import {requestsFor} from '../models/request.ts';
import {assignModels} from '../models/selection.ts';
import {canJoin} from '../shared/roles.ts';
import {reserveShell} from '../tools/shell/sdk.ts';

// Manager owns estimates and reassignment. Only the runtime can commit
// changes. The Observer independently sums the items against the run ledger.
export function estimateWork(
  s: Run,
  plan: Plan,
  tasks: Task[],
  attachments: Attachment[] = [],
  spec?: object,
  feedback: string[] = s.feedback,
  dispatch?: {ready: Task[]; available: number}
): WorkEstimate {
  const jobs = tasks.map(t => ({
    t,
    request: requestsFor(t, plan, t.id === 'T1' ? undefined : spec, feedback, attachments)
  }));
  if (dispatch) {
    let surplus = dispatch.available - jobs.reduce((sum, job) => sum + job.request.ceiling, 0);
    for (const task of dispatch.ready) {
      if (surplus <= 0) break;
      const job = jobs.find(job => job.t.id === task.id);
      if (job) surplus -= reserveShell(task, plan, job.request, surplus);
    }
  }
  const work = jobs.map(({t, request: {ceiling, items}}) => {
    return {
      task: t.id,
      instance: t.instance ?? t.agent,
      model: t.model,
      effort: t.effort,
      system: t.system,
      expected: t.cost,
      ceiling,
      calls: items
    };
  });
  const allocations = new Map<string, Allocation>();
  for (const row of work) {
    if (row.model === 'code') continue;
    const item: Allocation = allocations.get(row.instance) ?? {
      instance: row.instance,
      tasks: [],
      expected: 0,
      ceiling: 0
    };
    item.tasks.push(row.task);
    item.expected += row.expected;
    item.ceiling += row.ceiling;
    allocations.set(row.instance, item);
  }
  const owner = plan.tasks.find(t => t.id === 'T1' && t.role === 'Manager')?.instance;
  return {
    role: 'Manager',
    owner: owner ?? 'manager',
    work,
    allocations: [...allocations.values()],
    expected: work.reduce((sum, item) => sum + item.expected, 0),
    ceiling: work.reduce((sum, item) => sum + item.ceiling, 0)
  };
}

// Compare one actual dispatch at a time with the approved budget. In-flight
// jobs keep their full reservations. Model future settlements at expected
// cost and price every later batch at its ceiling when it becomes ready.
// This forecast cannot authorize work, remove a check or release a hold.
export function fundingOutlook(s: Run, estimate: WorkEstimate, ready: Task[], buffer: number) {
  const queue = new Map(estimate.work.map(item => [item.task, item]));
  const stage = {...s, done: [...s.done, ...(s.running ?? [])], running: [], dispatch: undefined};
  const quote = s.plan.budgetEstimate;
  const retry = s.iteration === 1 && !s.feedback.length && s.plan.config.iterations !== 1 ? (quote?.retry ?? 0) : 0;
  // Reserve any oversight that has not already been charged. Calculate
  // the initial cost once, then replace just the active wave by its cap.
  const expected = s.cost + s.reserved + buffer + estimate.expected;
  let peak = expected,
    batches = 0,
    batch = ready;
  while (queue.size) {
    if (!batch.length) return;
    let amount = expected;
    for (const task of batch) {
      const item = queue.get(task.id);
      if (!item) return;
      amount += Math.max(0, item.ceiling - item.expected);
      queue.delete(task.id);
      stage.done.push(task.id);
    }
    batches++;
    peak = Math.max(peak, amount);
    if (queue.size) batch = readyBatch(stage);
  }
  if (batches && Number.isSafeInteger(peak + retry) && retry >= 0) return {peak, retry, batches};
  return;
}

// Never change a pinned model, a comparison condition or a search contract.
// Reconsider only candidates that already satisfy every capability check.
export function cheaperAssignments(
  s: Run,
  estimate: WorkEstimate,
  attachments: Attachment[],
  spec: object | undefined,
  history: Observation[],
  {
    priorityTask,
    priorities = [],
    shortfall = 0,
    fullReservation = false
  }: {priorityTask?: string; priorities?: string[]; shortfall?: number; fullReservation?: boolean} = {}
) {
  const {config, catalog} = s.plan;
  if (!catalog.live || config.model || config.mode !== 'fleet') return [];
  const options = {
    mode: 'fleet',
    budget: config.budget,
    seconds: config.seconds,
    history,
    context: Buffer.byteLength(config.mission) + 3200,
    avoid: s.avoid
  };
  const changes = [];
  for (const row of estimate.work) {
    const task = s.plan.tasks.find(t => t.id === row.task);
    if (!task?.quality || task.webSearch) continue;
    const copy = {...task};
    assignModels([copy], catalog, options);
    let best = row.ceiling;
    let replacement;
    // Do not silently exchange an already approved, retired generator.
    if (!copy.ranking?.some(c => c.id === task.model)) continue;
    const preferred = priorityTask === task.id ? priorities : [];
    const ordered = preferred.length
      ? [...preferred.map(id => copy.ranking!.find(c => c.id === id)).filter(r => !!r), ...copy.ranking]
      : copy.ranking;
    for (const candidate of ordered) {
      if (
        candidate.reasons.length ||
        candidate.id === task.model ||
        (!fullReservation && candidate.cost > (task.models?.generation?.expected ?? row.expected))
      )
        continue;
      const next = {...task};
      assignModels([next], catalog, {...options, preferred: candidate.id, disableDecisions: !task.models?.decision});
      if (!next.model || (!fullReservation && next.cost > row.expected)) continue;
      let cost;
      try {
        cost = estimateWork(s, s.plan, [next], attachments, spec).ceiling;
      } catch {
        continue;
      }
      // When the entire repair is reserved, a lower ceiling can make it
      // affordable even if historical mean usage is slightly higher.
      if (cost >= best || (fullReservation && next.cost > cost)) continue;
      best = cost;
      next.reason = 'Manager が必要な能力と品質を確認し、予約額の小さいモデルに再配分しました。';
      next.ranking = copy.ranking;
      next.excluded = copy.ranking
        .filter(r => r.id !== next.model)
        .map(r => r.id + ' ' + (r.reasons.join('、') || '予算を考慮した再配分'));
      replacement = next;
      if (preferred.includes(next.model) && row.ceiling - best >= shortfall) break;
    }
    if (replacement) changes.push({previous: task.model, task: replacement, saving: row.ceiling - best});
  }
  return changes.sort((a, b) => b.saving - a.saving);
}

// Try the ordinary output allowance only if the high-effort reservation
// would stop dispatch. Do not change the model or drop a Decisions call.
export function compactManager(s: Run, task: Task, attachments: Attachment[], spec?: object) {
  if (task.role !== 'Manager' || task.preferredEffort !== 'high' || task.effort !== 'high') return;
  const copy = {...task, models: {...task.models}};
  if (!limitOutputEffort(copy, s.plan.catalog, '残予算に収めるため、推論量と出力の予約枠を抑えます。')) return;
  copy.preferredEffort = copy.effort;
  return {task: copy, ceiling: estimateWork(s, s.plan, [copy], attachments, spec).ceiling};
}

// A reporting query reads the plan and the delivery register. The Manager
// cannot declare a test passed or change the Observer's verdict.
export function managerAnswer(
  s: Run,
  {manager: source, progress, repair, settled = [], decided = []}: ReportSources
): ManagerReport {
  const {tasks, formation, outputs, estimate} = s.plan;
  const pending = tasks.filter(t => !s.done.includes(t.id));
  const total = tasks.length,
    done = total - pending.length;
  const next = pending.filter(t => [...t.deps, ...(t.after ?? [])].every(d => s.done.includes(d)));
  const deliverables = s.status === 'completed' && total && !pending.length ? outputs : [];
  const scope = s.plan.researchOnly ? 'Web 調査' : (s.plan.delivery?.name ?? '編成案');
  const answer = !total
    ? 'この構造は編成案まで作成しました。'
    : repair
      ? '未達項目を確認し、修正と再検証に必要な作業を ' + repair.tasks.length + ' 件見積もりました。'
      : done === total
        ? scope + 'について、全 ' + total + ' 件の作業から結果を受け取りました。'
        : total + ' 件のうち ' + done + ' 件が完了しました。未完了の作業は ' + pending.length + ' 件です。';
  return {
    role: 'Manager',
    question: '何を計画し、どこまで進みましたか？',
    source,
    progress,
    answer,
    done,
    total,
    delegated: !tasks.some(t => t.role === 'Manager'),
    scope,
    participants: formation?.instances.filter(i => i.addressable).length ?? 0,
    ...(!canJoin(s.plan)
      ? {
          joinPolicy:
            s.plan.resolved === 'single'
              ? 'Single では総合担当1個体が順に作業するため、役割の途中参加はありません。'
              : '途中参加をオフにしたため、初期の担当だけで作業します。'
        }
      : {}),
    joined: [...new Set(tasks.filter(t => t.join).map(t => t.role))],
    searches: s.plan.searches ?? 0,
    researchFiles: deliverables.length ? tasks.filter(t => t.webSearch).map(t => ({task: t.id, name: t.files[0]})) : [],
    remaining: pending.map(t => t.id + ' ' + t.name),
    next: next.map(t => t.name),
    outputs: deliverables,
    estimate,
    repair,
    remainingEstimate:
      repair?.expected ??
      pending
        .filter(t => !settled.includes(t.id))
        .reduce((n, t) => n + t.cost - (decided.includes(t.id) ? (t.models?.decision?.expected ?? 0) : 0), 0)
  };
}
