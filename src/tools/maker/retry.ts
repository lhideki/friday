import {auditBatch, auditEstimate} from '../../agents/audit.ts';
import {estimateWork} from '../../agents/manager.ts';
import {officerReserve} from '../../agents/officers.ts';
import {findings} from '../web-search.ts';
import {reviewContext} from '../computation/review.ts';
import type {CalculationSpec, ExperimentProgress, Files, ProposalResult, Run, Task} from '../../contracts/index.ts';
import {proposeWorkers, startWorkers, workerCapacity} from '../../fleet/worker-team.ts';
import {idleTask} from '../../fleet/dispatch.ts';
import {hasLegacyAssignment, taxonomy} from '../../fleet/taxonomy.ts';
import {limitOutputEffort} from '../../models/agent-models.ts';
import {requestsFor} from '../../models/request.ts';
import {envelope} from '../../workflows/workflow-schema.ts';
import {fundOptional, intervene, recordReassignment} from '../../runtime/funding.ts';
import {infer, rejectedTool} from '../../runtime/inference.ts';
import type {Runtime} from '../../runtime/runtime.ts';

export async function proposeTool(
  runtime: Runtime,
  s: Run,
  t: Task,
  files: Files,
  spec: CalculationSpec,
  signal: AbortSignal,
  progress: ExperimentProgress & {since: number}
): Promise<ProposalResult> {
  if (s.status !== 'running' || s.pending.length) return {stop: 'pause'};
  const {config} = s.plan;
  if (
    !s.plan.delivery.dynamic ||
    !t.quality ||
    t.id !== 'T2' ||
    !spec.toolAttempts ||
    progress.attempt > spec.toolAttempts ||
    !s.unsent ||
    s.unsent[t.id] !== 0
  )
    throw Error('追加生成の条件が一致しません。');
  // Additional proposals and parallel workers are new generations, even when
  // the original proposal was already approved before a pause.
  if (hasLegacyAssignment({catalog: s.plan.catalog, tasks: [t]})) return {stop: 'legacy'};
  const left = config.seconds * 1000 - s.ms - (Date.now() - s.clock);
  const elapsed = Date.now() - progress.since;
  const reserve =
    Math.max(12000, Math.min(90000, Math.ceil((elapsed / (progress.batches ?? progress.attempt - 1)) * 1.4))) +
    (s.plan.delivery.metric ? 18000 : 5000);
  if (left < reserve)
    return {stop: 'time', timing: {limitSeconds: config.seconds, remainingMs: Math.max(0, left), requiredMs: reserve}};
  const pending = s.plan.tasks.filter(item => item.id === t.id || idleTask(s, item));
  const attachments = runtime.inputs(s.id);
  const priorities = spec.metricGoal && s.plan.catalog.live ? taxonomy.routing[t.cap]?.targetModels : undefined;
  const funding = fundOptional(runtime, s, pending, attachments, spec, {continuation: t.id, priorities});
  let {manager, audit: budgetAudit} = funding;
  for (const change of funding.changes ?? []) {
    const {task, previous, saving, before, after} = change;
    recordReassignment(runtime, s, change);
    intervene(
      runtime,
      s,
      'reassign',
      before,
      after,
      '予算内で別案を検証するため、' + task.id + ' の予約額を減らしました。',
      {phase: 'experiment', task: task.id, previous, model: task.model, saving}
    );
  }
  const truncated = (progress.problem ?? progress.history?.at(-1)?.problem) === 'output_limit';
  // If only a small part of the output allowance is missing, quote a
  // shorter proposal on a copy. Never borrow from verification or reporting.
  let proposal = t;
  const price = s.plan.catalog.models.find(m => m.id === t.model)?.output;
  if (budgetAudit.decision === 'adjust' && !truncated && config.adaptive && price && price > 0) {
    const {limit} = envelope(t);
    const proposalLimit = limit - Math.ceil((budgetAudit.shortfall + 1) / price);
    if (proposalLimit >= Math.max(t.output, Math.ceil(limit * 0.8))) {
      const candidate = {...t, proposalLimit};
      const jobs = pending.map(item => (item === t ? candidate : item));
      const quote = estimateWork(s, s.plan, jobs, attachments, spec);
      const audit = auditEstimate(s, quote, jobs, officerReserve(s), t.id);
      if (audit.decision === 'approve') {
        intervene(
          runtime,
          s,
          'compact',
          budgetAudit,
          audit,
          '検証と報告の費用を確保し、次の案の出力上限を ' + proposalLimit + ' トークンに調整しました。',
          {task: t.id, phase: 'experiment'}
        );
        proposal = candidate;
        manager = quote;
        budgetAudit = audit;
      }
    }
  }
  const compact = proposal !== t || left < 120000 || truncated;
  const previousEffort = t.effort;
  if (compact && proposal === t && !budgetAudit.shortfall && limitOutputEffort(t, s.plan.catalog)) {
    runtime.record(s, 'effort_change', t.id + ' · ' + t.effortReason, {
      agent: t.agent,
      instance: t.instance,
      model: t.model,
      task: t.id,
      previousEffort,
      effort: t.effort,
      effortReason: t.effortReason,
      cause: 'capacity',
      definition: s.plan
    });
    manager = estimateWork(s, s.plan, pending, attachments, spec);
    budgetAudit = auditEstimate(s, manager, pending, officerReserve(s), t.id);
  }
  // Increase the breadth as evidence accumulates. The baseline and any
  // corrective retry run first. Never turn a single output into duplicate work.
  const width =
    progress.best && proposal === t && !progress.problem && !truncated && !budgetAudit.shortfall
      ? Math.min(
          workerCapacity(s, t),
          spec.toolAttempts - progress.attempt + 1,
          progress.attempt,
          spec.searchPatience && !s.briefing?.targetTrials ? spec.searchPatience - (progress.stale ?? 0) : Infinity
        )
      : 1;
  let stage = s;
  let siblings: Task[] = [];
  for (let count = width; count > 1; count--) {
    const candidate = proposeWorkers(s, t, count);
    const jobs = [...pending, ...candidate.siblings];
    const quote = estimateWork(candidate.stage, candidate.stage.plan, jobs, attachments, spec);
    const audit = auditEstimate(candidate.stage, quote, jobs, officerReserve(s), t.id);
    if (audit.decision === 'invalid') throw Error('並列実験の見積もりが一致しません。');
    if (audit.decision !== 'approve') continue;
    stage = candidate.stage;
    siblings = candidate.siblings;
    manager = quote;
    budgetAudit = audit;
    break;
  }
  const estimateId = s.id + '-' + (s.seq + 1);
  runtime.record(s, 'manager_estimate', '次の案から最終報告までの予約額を再計算しました。', {
    agent: manager.owner,
    role: 'Manager',
    estimate: manager
  });
  if (budgetAudit.decision === 'invalid') throw Error('追加実験の見積もりが一致しません。');
  if (budgetAudit.shortfall) {
    intervene(runtime, s, 'stop', budgetAudit, null, '最終評価と報告に必要な額を確保し、追加の提案を終了します。');
    return {stop: 'budget'};
  }
  const {since, ...summary} = progress;
  const context = reviewContext(t, stage.plan, files);
  const evidence = t.evidenceLimit ? findings(stage.plan.tasks, files) : undefined;
  const jobs = [t, ...siblings].map((worker, index) => {
    const focus = siblings.length
      ? stage.plan.formation.instances.find(i => i.id === worker.instance)?.behavior
      : undefined;
    const experiment = {...summary, attempt: progress.attempt + index, compact, focus};
    const prior = {...context, experiment};
    const request = requestsFor(
      index ? worker : proposal,
      stage.plan,
      spec,
      stage.feedback,
      [],
      evidence,
      undefined,
      undefined,
      prior
    );
    return {t: worker, request, cap: request.ceiling};
  });
  const audit = auditBatch(stage, jobs, manager, t.id);
  if (audit.stop || audit.searches) throw Error('追加実験の監査に失敗しました。');
  if (siblings.length) {
    s.plan = stage.plan;
    s.briefing = stage.briefing;
    s.done = stage.done;
    for (const worker of siblings) delete s.results[worker.id];
  }
  const message = siblings.length
    ? 'Worker ' +
      jobs.length +
      ' 個体で第 ' +
      progress.attempt +
      '〜' +
      (progress.attempt + siblings.length) +
      ' 案を並列に検証します。'
    : '開発用データの結果を引き継ぎ、第 ' + progress.attempt + ' 案を検証します。';
  runtime.record(s, 'observer_audit', message, {
    agent: 'observer',
    brief: s.briefEvent,
    audit,
    estimateId,
    budgetAudit,
    ...(siblings.length ? {definition: s.plan, profile: s.briefing} : {})
  });
  // Reserve the entire wave before the first asynchronous call, and
  // settle all submitted jobs even when one has an unknown charge.
  const batch = s.seq + 1;
  s.reserved += audit.required;
  for (const {t: worker, cap} of jobs) {
    s.unsent[worker.id] = cap;
    s.batches[worker.id] = batch;
    if (!s.inflight.includes(worker.id)) s.inflight.push(worker.id);
  }
  startWorkers(runtime, s, siblings, batch);
  const results = await Promise.allSettled(
    jobs.map(async ({t: worker, request}) => {
      try {
        const program = await infer(runtime, s, worker, request, signal, batch);
        if (!program || !('command' in program)) throw Error('実行する処理がありません。');
        return {workerTask: worker.id, program};
      } catch (error) {
        if (s.unsent?.[worker.id]) throw error;
        return {workerTask: worker.id, program: rejectedTool(error, worker.id)};
      }
    })
  );
  const proposals = results.map((result, i) => {
    if (result.status === 'rejected') {
      const error = result.reason;
      if (error instanceof Error && i > 0) throw Object.assign(error, {workerTask: jobs[i].t.id});
      throw error;
    }
    return result.value;
  });
  return {program: proposals[0].program, peers: proposals.slice(1)};
}
