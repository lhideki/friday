import {auditBatch} from '../agents/audit.ts';
import {reserveShell} from '../tools/shell/sdk.ts';
import {findings} from '../tools/web-search.ts';
import {PreviewUnavailable} from '../tools/verification/browser.ts';
import {fileChecks} from '../tools/verification/files.ts';
import {simulationChecks} from '../tools/verification/simulation.ts';
import {reviewContext} from '../tools/computation/review.ts';
import {toolInspection} from '../tools/maker/jobs.ts';
import type {Attachment, Check, Run, Task} from '../contracts/index.ts';
import {CompletionQueue, take} from '../fleet/dispatch.ts';
import {readyBatch, release, scale} from '../fleet/scaling.ts';
import {coordinate} from '../fleet/strategy.ts';
import {requestsFor} from '../models/request.ts';
import {ModelHttpError} from '../models/http-error.ts';
import {primaryRole, roleLabel} from '../shared/roles.ts';
import {terminal} from '../persistence/run-store.ts';
import {isWriting} from '../planning/deliverables.ts';
import {readerChecks} from '../tools/verification/text.ts';
import {pendingJoin} from './admission.ts';
import {finishUnavailable} from './local-operations.ts';
import {evaluate} from './evaluation.ts';
import {execute} from './execution.ts';
import {fundBatch} from './funding.ts';
import {releaseUnsent} from './inference.ts';
import {handoffFor, inspection, supportFor} from './participation.ts';
import type {Runtime} from './runtime.ts';

// Dispatch reserves a whole batch and marks its jobs in flight before any
// model call. Only a matching, fully unsent start is safe to queue again.
export function recoverUnsent(runtime: Runtime, s: Run) {
  if (!s.plan.catalog.live || !s.inflight?.length || !s.unsent) return;
  const latest = runtime.db.prepare(
    `SELECT json_extract(data,'$.type') AS type, json_extract(data,'$.cap') AS cap,
      json_extract(data,'$.batch') AS batch FROM events
    WHERE run=? AND seq>=? AND json_extract(data,'$.task')=? ORDER BY seq DESC LIMIT 1`
  );
  for (const id of s.inflight) {
    const batch = s.batches?.[id],
      amount = s.unsent?.[id];
    if (
      !Number.isSafeInteger(batch) ||
      batch < 1 ||
      !Number.isSafeInteger(amount) ||
      amount <= 0 ||
      !s.running?.includes(id)
    )
      return;
    const event = latest.get(s.id, batch, id);
    if (event?.type !== 'start' || event.batch !== batch || event.cap !== amount) return;
  }
  // The search slots for every sibling were reserved before the first
  // start was saved. A crash can leave the last start unwritten.
  const searches = s.plan.tasks.filter(t => t.webSearch && s.running.includes(t.id) && s.unsent?.[t.id]).length;
  if (!Number.isSafeInteger(s.searchUsed) || searches > s.searchUsed) return;
  s.searchUsed -= searches;
  s.inflight = [];
}

// Every completion wakes the dispatcher. Integration waits only for its
// declared inputs. Changes to the plan, pause and failure drain work that
// is already reserved before replacing the revision or handling a retry.
export async function advance(runtime: Runtime, s: Run, attachments: Attachment[]) {
  const queue = new CompletionQueue(),
    failures = [];
  const controller = new AbortController();
  runtime.aborters.set(s.id, controller);
  const remaining = s.plan.config.seconds * 1000 - s.ms - (Date.now() - s.clock);
  const timer = setTimeout(() => controller.abort(), Math.max(0, remaining));
  let stop;
  try {
    do {
      const rosterChange = queue.size && pendingJoin(s);
      if (
        !queue.pending &&
        !rosterChange &&
        !failures.length &&
        !stop &&
        !controller.signal.aborted &&
        s.status === 'running' &&
        !s.pending.length
      ) {
        const ready = readyBatch(s);
        if (ready.length) stop = dispatch(runtime, s, ready, attachments, queue, controller.signal);
        if (!queue.size && !stop) throw Error('着手できる作業がありません。');
      }
      if (!queue.size) break;
      const result = await queue.next();
      if (result.error) failures.push({task: result.task, error: result.error});
    } while (queue.size);
  } finally {
    // Even a synchronous admission error must not leave detached writers.
    if (queue.size) controller.abort();
    while (queue.size) await queue.next();
    clearTimeout(timer);
    runtime.aborters.delete(s.id);
  }
  if (terminal.includes(s.status)) return;
  if (controller.signal.aborted) return runtime.limit(s, '時間上限');
  if (failures.length) {
    // Walkthroughs run before UserReviewer sends its first request. Leave
    // any concurrent call with unknown usage in flight and fully reserved.
    const unavailable = failures.filter(f => f.error instanceof PreviewUnavailable);
    for (const {task} of unavailable)
      if (task.role === 'UserReviewer') s.inflight = s.inflight.filter(id => id !== task.id);
    releaseUnsent(s);
    if (finishUnavailable(runtime, s, failures)) return;
    if (!s.reserved && failures.length === 1 && failures[0].error.designIssues)
      return evaluate(runtime, s, attachments, undefined, failures[0].error.designIssues);
    const invalid = failures.map(f => f.error.invalidTask);
    if (!s.reserved && invalid.every((id): id is string => !!id))
      return evaluate(
        runtime,
        s,
        attachments,
        invalid,
        undefined,
        failures.filter(f => f.error.outputLimit).map(f => f.task.id),
        Object.fromEntries(failures.map(f => [f.task.id, f.error.correction]))
      );
    const {catalog} = s.plan;
    if (!catalog.live) s.reserved = 0;
    if (runtime.retainVerified(s, '追加の改善中にエラーが発生しました。')) return;
    runtime.advise(s, {phase: 'execution', stop: s.reserved ? 'unsettled' : 'error'});
    s.status = 'failed';
    const {task: owner, error: failure} = failures[0];
    const task = s.plan.tasks.find(t => t.parallelFor === owner.id && t.id === failure.workerTask) ?? owner;
    if (unavailable.length === failures.length) {
      runtime.record(s, 'error', failure.message + (s.reserved ? ' 未精算額を確認してください。' : ''), {
        task: task.id,
        agent: task.agent,
        instance: task.instance
      });
      return;
    }
    if (failure instanceof ModelHttpError) {
      const role = primaryRole(task);
      runtime.record(
        s,
        'error',
        roleLabel(role) +
          '(' +
          task.id +
          ') · ' +
          failure.message +
          (s.reserved ? ' 利用額を確認できないため、予約額を保持して再送を停止しました。' : ''),
        {
          task: task.id,
          agent: task.agent,
          instance: task.instance,
          role,
          ...failure.details
        }
      );
      return;
    }
    const detail = Number.isInteger(failure?.status)
      ? ' HTTP ' + failure.status
      : failure?.cause?.code === 'ENOTFOUND'
        ? ' DNS'
        : '';
    runtime.record(
      s,
      'error',
      failures.every(({task: t}) => t.tool && !t.quality)
        ? 'ローカル処理に失敗しました。入力の形式と説明変数に変化があるかを確認してください。'
        : catalog.live
          ? 'モデルの呼び出し、応答検証、または試験に失敗しました。' +
            detail +
            (s.reserved ? ' 未精算額を確認してください。' : '')
          : '生成または Chromium 試験に失敗しました。環境を確認してください'
    );
    return;
  }
  if (stop) {
    const {reason, work, audit, meta} = stop;
    const budget = 'budgetAudit' in meta ? meta.budgetAudit : undefined;
    const advice = runtime.advise(s, {phase: 'dispatch', stop: reason, work, buffer: budget?.buffer}, budget);
    s.status = reason === 'strategy' ? 'blocked' : 'limit';
    runtime.record(s, s.status, [...(audit?.violations ?? []), advice.text].join(' / '), meta);
  }
}

function dispatch(
  runtime: Runtime,
  s: Run,
  ready: Task[],
  attachments: Attachment[],
  queue: CompletionQueue,
  signal: AbortSignal
) {
  const {catalog} = s.plan;
  const files = runtime.textFiles(s.id, s.rev, s.iteration);
  const spec = files['spec.json'] && JSON.parse(files['spec.json']);
  const funding = fundBatch(runtime, s, ready, attachments, spec);
  if (funding.wait) return;
  if (funding.stop)
    return {
      reason: funding.stop,
      work: funding.manager.work,
      meta: {budgetAudit: funding.audit, estimateId: funding.estimateId}
    };
  const tasks = funding.ready;
  const jobs = tasks.map(t => {
    const evidence = t.evidenceLimit ? findings(s.plan.tasks, files) : undefined;
    const support = supportFor(t, s.plan, files);
    const implementation = t.id === 'Q1' && !t.tool ? inspection(spec, files, t.workflow, s.plan) : undefined;
    const prior =
      t.workflow === 'tool-check'
        ? toolInspection(runtime, s, t)
        : t.tool && t.quality
          ? reviewContext(t, s.plan, files)
          : handoffFor(t, s, files);
    const request = requestsFor(t, s.plan, spec, s.feedback, attachments, evidence, support, implementation, prior);
    const quote = funding.manager.work.find(row => row.task === t.id)?.calls.find(c => c.purpose === 'generation');
    reserveShell(t, s.plan, request, quote?.shellAllowance);
    return {t, request, implementation, cap: request.ceiling};
  });
  const audit = auditBatch(s, jobs, funding.manager);
  if (audit.stop) return {reason: audit.stop, work: audit.work, audit, meta: {audit}};
  const deliveries = tasks.map(t => take(s, t));
  if (s.dispatch) for (const entry of s.dispatch.ready) entry.wait++;
  s.running.push(...tasks.map(t => t.id));
  const total = audit.required;
  for (const task of tasks) {
    const exchange = coordinate(s, task, files);
    if (exchange)
      runtime.record(s, 'coordination', exchange.text, {
        agent: task.agent,
        instance: task.instance,
        task: task.id,
        exchange
      });
  }
  scale(runtime, s, tasks);
  runtime.record(s, 'observer_audit', jobs.map(j => j.t.id).join(' + ') + ' の担当・依存関係・予算を確認しました。', {
    agent: 'observer',
    brief: s.briefEvent,
    audit,
    estimateId: funding.estimateId,
    budgetAudit: funding.audit
  });
  s.searchUsed += audit.searches;
  s.reserved += total;
  s.unsent ??= {};
  const batch = s.seq + 1;
  if (catalog.live) for (const {t, cap} of jobs) s.unsent[t.id] = cap;
  for (const [index, {t, cap, request}] of jobs.entries()) {
    if (catalog.live && t.quality) s.inflight.push(t.id);
    s.batches[t.id] = batch;
    runtime.record(s, 'start', t.name + 'を開始しました。', {
      task: t.id,
      agent: t.agent,
      instance: t.instance,
      model: t.model,
      system: t.system,
      effort: t.effort,
      effortReason: t.effortReason,
      calls: request.items,
      cap,
      batch,
      dependencies: t.deps,
      ...deliveries[index]
    });
  }
  // One isolated browser session feeds all user perspectives in a batch.
  let walkthroughResult: Promise<Check[]> | Check[] | undefined;
  const kind = s.plan.delivery?.kind;
  if (!s.briefing) throw Error('フリートの監査方針がありません。');
  const policy = s.briefing.fuzzy;
  const checks = () =>
    (walkthroughResult ??= isWriting(kind)
      ? readerChecks(
          files,
          policy,
          tasks.some(t => t.checkIndices?.includes(2))
        )
      : runtime.inspectUser
        ? runtime.inspectUser(files, s.plan.features, signal, policy)
        : s.plan.delivery.simulation
          ? simulationChecks(s, files, true)
          : fileChecks(files, s.plan.delivery, signal, {user: true, policy}));
  for (const job of jobs) {
    const {t} = job;
    queue.add(
      t,
      execute(runtime, s, job, files, spec, signal, batch, checks).finally(() => {
        s.running = s.running.filter(id => id !== t.id);
        release(runtime, s, t);
      })
    );
  }
  return undefined;
}
