import {auditEstimate} from '../agents/audit.ts';
import {cheaperAssignments, compactManager, estimateWork, fundingOutlook} from '../agents/manager.ts';
import {officerReserve} from '../agents/officers.ts';
import type {Attachment, BudgetAudit, Intervention, Run, Task, WorkEstimate} from '../contracts/index.ts';
import {idleTask} from '../fleet/dispatch.ts';
import {remainingWorkBudget} from '../shared/question-ledger.ts';
import type {Runtime} from './runtime.ts';
import {money as usd} from '../shared/metrics.ts';

interface Reassignment {
  task: Task;
  previous: string | null;
  previousEffort?: string;
}
export interface OptionalFunding {
  manager: WorkEstimate;
  audit: BudgetAudit;
  changes?: (Reassignment & {before: BudgetAudit; after: BudgetAudit; saving: number})[];
}
interface BatchFunding {
  ready: Task[];
  manager: WorkEstimate;
  estimateId: string;
  audit: BudgetAudit;
  wait?: boolean;
  stop?: string;
}

export function intervene(
  runtime: Runtime,
  s: Run,
  action: string,
  before: BudgetAudit,
  after: BudgetAudit | null,
  text: string,
  extra: Partial<Intervention> = {}
) {
  runtime.record(
    s,
    'budget_intervention',
    text +
      ' 介入前の見込み ' +
      usd(before.forecast) +
      ' / 上限 ' +
      usd(before.budget) +
      (after ? ' · 見直し後 ' + usd(after.forecast) : ''),
    {agent: 'observer', brief: s.briefEvent, intervention: {role: 'Observer', action, before, after, ...extra}}
  );
}

export function recordReassignment(runtime: Runtime, s: Run, {task, previous, previousEffort}: Reassignment) {
  const meta = {
    agent: task.agent,
    task: task.id,
    instance: task.instance,
    previous,
    model: task.model,
    system: task.system,
    previousEffort,
    effort: task.effort,
    effortReason: task.effortReason,
    definition: s.plan,
    cause: 'budget'
  };
  if (previous !== task.model)
    runtime.record(
      s,
      'model_change',
      task.id + ' の予算を見直し、' + previous + ' から ' + task.model + ' に変更しました。',
      meta
    );
  if (previousEffort !== task.effort)
    runtime.record(s, 'effort_change', task.id + ' の再配分に伴って推論量を調整しました。', {
      ...meta,
      issues: ['予算の見直し']
    });
}

// Extra work must fit at full price, including the remaining oversight.
// Try cheaper assignments on copies. If the whole path still cannot fit,
// leave both the live plan and the event stream untouched.
export function fundOptional(
  runtime: Runtime,
  s: Run,
  pending: Task[],
  attachments: Attachment[],
  spec: object | undefined,
  {continuation, priorities, repair}: {continuation?: string; priorities?: string[]; repair?: boolean} = {}
): OptionalFunding {
  const buffer = officerReserve(s);
  const check = (stage: Run, tasks: Task[]) => {
    const manager = estimateWork(stage, stage.plan, tasks, attachments, spec);
    return {manager, audit: auditEstimate(stage, manager, tasks, buffer, continuation)};
  };
  const initial = check(s, pending);
  if (initial.audit.decision !== 'adjust' || (!continuation && !s.plan.config.adaptive)) return initial;
  const history = runtime.observations.history(s.plan.catalog);
  const candidates = cheaperAssignments(s, initial.manager, attachments, spec, history, {
    priorityTask: continuation,
    priorities,
    shortfall: initial.audit.shortfall,
    fullReservation: repair
  });
  const plan = {...s.plan, tasks: s.plan.tasks.map(t => ({...t}))};
  const stage = {...s, plan};
  const ids = new Set(pending.map(t => t.id));
  const tasks = plan.tasks.filter(t => ids.has(t.id));
  const changes = [];
  let result = initial;
  for (const change of candidates) {
    if (change.task.id !== continuation && !s.plan.config.adaptive) continue;
    const current = tasks.find(t => t.id === change.task.id);
    if (!current) throw Error('見積もりに対応する作業が見つかりません。');
    const previousEffort = current.effort,
      before = result.audit;
    Object.assign(current, change.task);
    result = check(stage, tasks);
    changes.push({...change, previousEffort, before, after: result.audit});
    if (result.audit.decision === 'adjust') continue;
    if (result.audit.decision !== 'approve') return result;
    // Keep task identity for an active Worker proposing the next trial.
    for (const {task} of changes) Object.assign(pending.find(t => t.id === task.id)!, task);
    s.plan.estimate = s.plan.tasks.reduce((sum, t) => sum + t.cost, 0);
    return {...result, changes};
  }
  return initial;
}

function estimate(
  runtime: Runtime,
  s: Run,
  pending: Task[],
  ready: Task[],
  attachments: Attachment[],
  spec: object | undefined
) {
  const manager = estimateWork(s, s.plan, pending, attachments, spec, s.feedback, {
    ready,
    available: remainingWorkBudget(s) - officerReserve(s)
  });
  const estimateId = s.id + '-' + (s.seq + 1);
  runtime.record(
    s,
    'manager_estimate',
    '残作業を ' + usd(manager.expected) + ' と見積もりました。予約額の合計は ' + usd(manager.ceiling) + ' です。',
    {agent: manager.owner, role: manager.role, estimate: manager}
  );
  return {
    manager,
    estimateId,
    audit: auditEstimate(s, manager, ready, s.plan.config.finalReview ? officerReserve(s) : 0)
  };
}

// Coordinate the two roles at a dispatch boundary. A constrained plan may
// switch an eligible model or defer independent work. It can never raise the
// approved cap or issue new searches. Re-audit each change before dispatch.
export function fundBatch(
  runtime: Runtime,
  s: Run,
  ready: Task[],
  attachments: Attachment[],
  spec: object | undefined
): BatchFunding {
  const pending = s.plan.tasks.filter(t => idleTask(s, t));
  let result = estimate(runtime, s, pending, ready, attachments, spec);
  // Charges for active jobs are already reserved. Let them settle before
  // considering a downgrade or a stop that may turn out to be unnecessary.
  if (s.reserved && s.running?.length && result.audit.decision === 'adjust') return {...result, wait: true, ready: []};
  // A peak over the sum of every ceiling is a warning. Preserve a
  // feasible first pass and its recovery allowance until real charges
  // require a new quote. Never override an actual funding shortfall.
  const outlook = () => {
    if (result.audit.decision !== 'watch') return;
    const forecast = fundingOutlook(s, result.manager, ready, officerReserve(s));
    if (forecast && forecast.peak + forecast.retry <= result.audit.budget) return forecast;
    return;
  };
  if (['adjust', 'watch'].includes(result.audit.decision)) {
    const changes = outlook()
      ? []
      : cheaperAssignments(s, result.manager, attachments, spec, runtime.observations.history(s.plan.catalog));
    for (const {previous, task, saving} of changes) {
      if (result.audit.decision === 'approve' || outlook()) break;
      const current = s.plan.tasks.find(t => t.id === task.id);
      if (!current) throw Error('見積もりに対応する作業が見つかりません。');
      const previousEffort = current.effort;
      Object.assign(current, task);
      s.plan.estimate = s.plan.tasks.reduce((sum, t) => sum + t.cost, 0);
      recordReassignment(runtime, s, {task, previous, previousEffort});
      const prior = result.audit;
      result = estimate(runtime, s, pending, ready, attachments, spec);
      intervene(
        runtime,
        s,
        'reassign',
        prior,
        result.audit,
        'Manager に再配分を求め、' + task.id + ' の予約額を ' + usd(saving) + ' 減らしました。',
        {task: task.id, previous, model: task.model, saving}
      );
    }
    if (result.audit.decision === 'adjust' && ready.length > 1) {
      // Serialize expensive parallel calls so their unused reservations can
      // fund the remaining calls. Count deferred jobs at expected cost.
      const original = ready;
      const cost = (t: Task) => result.manager.work.find(w => w.task === t.id)!;
      const sorted = ready.toSorted(
        (a, b) => cost(a).ceiling - cost(a).expected - (cost(b).ceiling - cost(b).expected)
      );
      for (let n = sorted.length - 1; n > 0; n--) {
        const subset = sorted.slice(0, n);
        const audit = auditEstimate(s, result.manager, subset, s.plan.config.finalReview ? officerReserve(s) : 0);
        if (!['approve', 'watch'].includes(audit.decision)) continue;
        const deferred = original.filter(t => !subset.includes(t)).map(t => t.id);
        intervene(
          runtime,
          s,
          'defer',
          result.audit,
          audit,
          '同時に予約すると上限を超えるため、' + deferred.join('、') + ' は精算後に再判定します。',
          {deferred}
        );
        ready = subset;
        result.audit = audit;
        break;
      }
    }
    if (result.audit.decision === 'adjust' && ready.length === 1) {
      const task = ready[0];
      const prior = result.audit;
      const row = result.manager.work.find(w => w.task === task.id);
      const compact = compactManager(s, task, attachments, spec);
      if (row && compact && row.ceiling - compact.ceiling >= prior.shortfall) {
        const previousEffort = task.effort;
        Object.assign(task, compact.task);
        recordReassignment(runtime, s, {task, previous: task.model, previousEffort});
        result = estimate(runtime, s, pending, ready, attachments, spec);
        intervene(
          runtime,
          s,
          'effort',
          prior,
          result.audit,
          'Manager が ' + task.id + ' の推論量を抑え、同じモデルで再見積もりしました。',
          {task: task.id, model: task.model, saving: prior.required - result.audit.required}
        );
      }
    }
    if (result.audit.decision === 'watch' && !s.watching) {
      const plan = outlook();
      intervene(
        runtime,
        s,
        'watch',
        result.audit,
        null,
        plan
          ? '各回の予約と残作業を含む見込みは最大 ' +
              usd(plan.peak) +
              '、修正の予備費は ' +
              usd(plan.retry) +
              ' です。担当を維持し、精算後に再計算します。'
          : '全作業の予約額は最大 ' +
              usd(result.audit.peak) +
              ' です。追加の委譲を抑え、精算のたびに予算を確認します。',
        plan ? {outlook: plan} : {}
      );
    }
  }
  // Once every affordable reassignment has failed, independently quote
  // the pending report as well. Do not tighten the dispatch condition.
  if (result.audit.decision === 'adjust' && result.audit.buffer < officerReserve(s))
    result.audit = auditEstimate(s, result.manager, ready, officerReserve(s));
  s.watching = result.audit.decision === 'watch';
  if (['adjust', 'invalid'].includes(result.audit.decision)) {
    const invalid = result.audit.decision === 'invalid';
    intervene(
      runtime,
      s,
      'stop',
      result.audit,
      null,
      invalid
        ? '予算の内訳を照合できないため、新規の委譲を停止します。'
        : '残作業を含めると ' + usd(result.audit.shortfall) + ' 不足するため、新規の委譲を停止します。'
    );
    return {...result, stop: invalid ? 'strategy' : 'budget', ready: []};
  }
  return {...result, ready};
}
