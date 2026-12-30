import {auditEstimate} from '../agents/audit.ts';
import {estimateWork} from '../agents/manager.ts';
import {officerReserve} from '../agents/officers.ts';
import type {Advice, BudgetAudit, ResourceProposal, Run} from '../contracts/index.ts';
import {maxBudget} from '../planning/budget.ts';
import {money as usd} from '../shared/metrics.ts';
import {remainingWorkBudget, workBudget} from '../shared/question-ledger.ts';
import {maxSeconds} from '../shared/time.ts';
import type {Runtime} from './runtime.ts';

// Only settled, evidenced work is eligible. A local program may already
// have caused effects. Another budget cannot authorize its replay.
function eligible(s: Run) {
  return (
    s.status === 'running' &&
    !s.reserved &&
    !s.running.length &&
    !s.inflight.length &&
    !s.questionUsage?.held &&
    !s.questionUsage?.pending &&
    !s.localOperations &&
    !s.refinement &&
    !s.pending.length &&
    !s.requests?.length &&
    !s.plan.issues.length &&
    s.done.length > 0 &&
    new Set(s.done).size === s.done.length &&
    s.done.every(id => !!s.results[id] && s.plan.tasks.some(t => t.id === id)) &&
    !s.observation?.progress?.stalled &&
    !s.observation?.resources
  );
}

// Once the clock expires we use the existing plan and saved artifacts only.
// Without a time estimate for this strategy there is no quantified request.
export function timeReview(runtime: Runtime, s: Run) {
  const {config, resolved, tasks} = s.plan;
  const assessment = config.planning?.assessment;
  if (
    !eligible(s) ||
    s.rev !== 1 ||
    assessment?.strategy !== resolved ||
    !assessment.time ||
    assessment.time.seconds <= config.seconds
  )
    return;
  const pending = tasks.filter(t => !s.done.includes(t.id));
  if (!pending.length) return;
  try {
    const spec = runtime.textFiles(s.id, s.rev, s.iteration)['spec.json'];
    const manager = estimateWork(s, s.plan, pending, runtime.inputs(s.id), spec ? JSON.parse(spec) : undefined);
    const audit = auditEstimate(s, manager, pending, officerReserve(s));
    if (audit.decision === 'invalid') return;
    return {work: manager.work, audit};
  } catch {
    // The estimate is optional. Preserve the original stop on any mismatch.
    return;
  }
}

export function reviewResources(s: Run, advice: Advice, audit: BudgetAudit): ResourceProposal | undefined {
  const {config, tasks} = s.plan;
  const time = advice.stop === 'time';
  if (
    !eligible(s) ||
    advice.rev !== s.rev ||
    advice.iteration !== s.iteration ||
    (time && (s.rev !== 1 || config.planning?.assessment?.strategy !== s.plan.resolved)) ||
    (!time && advice.stop !== 'budget') ||
    advice.decision !== 'stop' ||
    advice.progress?.stalled ||
    (advice.repeated && !advice.resolved) ||
    (config.iterations !== null &&
      s.iteration >= config.iterations &&
      (advice.phase === 'verification' || advice.phase === 'format'))
  )
    return;
  const {work} = advice;
  const quoted = tasks.filter(t => work.some(job => job.task === t.id));
  if (
    !work.length ||
    quoted.length !== work.length ||
    new Set(work.map(t => t.task)).size !== work.length ||
    quoted.some(t => t.webSearch || t.parallelFor || !t.model) ||
    work.some(t => !Number.isSafeInteger(t.ceiling) || t.ceiling < 0)
  )
    return;
  const remaining = remainingWorkBudget(s);
  const total = work.reduce((n, w) => n + w.ceiling, 0);
  const expected = total + audit.buffer;
  const spent = s.cost + (s.questionUsage?.spent ?? 0);
  // The next dispatch can be less expensive than the whole unfinished
  // path. Quote the latter, including inspection and reporting, once.
  if (
    audit.role !== 'Observer' ||
    !['approve', 'adjust'].includes(audit.decision) ||
    audit.shortfall !== Math.max(0, audit.forecast - audit.budget) ||
    audit.forecast !== s.cost + audit.required + audit.buffer ||
    !Number.isSafeInteger(audit.buffer) ||
    audit.buffer < 0 ||
    (!time && audit.decision !== 'adjust') ||
    audit.budget !== workBudget(s) ||
    audit.spent !== s.cost ||
    audit.reserved !== 0 ||
    audit.remaining !== remaining ||
    audit.ceiling !== total ||
    audit.peak !== expected + s.cost ||
    advice.required !== expected ||
    advice.remaining !== remaining ||
    advice.budget !== audit.budget ||
    advice.spent !== s.cost ||
    advice.reserved !== 0 ||
    advice.shortfall !== Math.max(0, expected - remaining) ||
    remaining < 0 ||
    audit.buffer < officerReserve(s)
  )
    return;
  const elapsedMs = s.ms + (s.clock ? Math.max(0, Date.now() - s.clock) : 0);
  const {budget, seconds} = config;
  const extraBudget = Math.max(0, expected - remaining);
  const extraSeconds = time ? (config.planning?.assessment?.time?.seconds ?? seconds) - seconds : 0;
  if (
    ![spent, elapsedMs, budget, seconds, extraBudget, extraSeconds].every(n => Number.isSafeInteger(n) && n >= 0) ||
    (time ? !extraSeconds || elapsedMs < seconds * 1000 : !extraBudget || elapsedMs >= seconds * 1000) ||
    budget + extraBudget > maxBudget ||
    seconds + extraSeconds > maxSeconds ||
    elapsedMs >= (seconds + extraSeconds) * 1000
  )
    return;
  const reason = time ? 'time' : advice.phase === 'dispatch' ? 'dispatch' : 'repair';
  const progress = reason === 'repair' ? '検査の未達箇所を修正し再検証する' : '残作業を続ける';
  const text = [
    'Manager から Owner への検討依頼です。完了記録 ' +
      s.done.length +
      ' 件。' +
      progress +
      'ための ' +
      work.length +
      ' 件と確認・報告を合わせた予約の見積もりは ' +
      usd(expected) +
      ' です。',
    extraBudget
      ? '予算は ' + usd(budget) + ' に ' + usd(extraBudget) + ' を追加すると ' + usd(budget + extraBudget) + ' です。'
      : '',
    extraSeconds
      ? '当初の所要時間の見積もりに合わせるには、上限 ' +
        seconds +
        ' 秒に ' +
        extraSeconds +
        ' 秒を追加して ' +
        (seconds + extraSeconds) +
        ' 秒とする案です。'
      : '',
    '達成は未確認です。範囲を絞る方法もあります。上限は変更していません。この実行への追加承認や自動再開はできません。'
  ].join('');
  return {
    role: 'Manager',
    reason,
    budget,
    seconds,
    spent,
    elapsedMs,
    completed: s.done.length,
    jobs: work.length,
    work: total,
    oversight: audit.buffer,
    extraBudget,
    extraSeconds,
    text
  };
}
