import type {Advice, Check, Finding, ObserverReport, ReportSources, ReviewInput, Run} from '../contracts/index.ts';
import {remainingWorkBudget, workBudget} from '../shared/question-ledger.ts';
import {money as usd} from '../shared/metrics.ts';
import {unmet} from './improvements.ts';

export {strategyBrief} from '../fleet/strategy-brief.ts';

const reasons: Record<string, string> = {
  strategy: '編成と実行条件が一致しません',
  budget: '残予算が不足しています',
  iterations: '反復回数の上限に達しました',
  time: '時間の上限に達しました',
  stalled: '修正が進まないため、追加の推論を停止しました',
  search: '確認済みの Web 検索回数に達しました',
  unsettled: '未精算の呼び出しがあるため再送を保留しました',
  unavailable: '再試行できる担当や代替モデルがありません',
  error: '実行環境または応答を確認してください',
  empty: '試験結果がありません',
  operations: '許可した操作の完了を確認できないため、再送せず停止しました',
  evidence: 'この版の検査記録と保存結果の一致を確認できないため、成果物を確定しません'
};

// Describe the boundary of the checks, without copying free-form model
// text, source data, or a previous attempt's verdict into the report.
export function verificationLimits({plan, localOperations}: Run) {
  const {delivery} = plan;
  const limits: string[] = [];
  if (localOperations)
    limits.push(
      'ローカル操作の検査は許可した対象、実行記録と観測時点の状態に限られます。回答全体の正確さは未確認です。'
    );
  if (plan.catalog.live && plan.tasks.some(t => t.webSearch))
    limits.push('出典の形式や URL の一致だけでは、原資料が各主張を裏付けるかは確認できません。');
  if (!plan.researchOnly && !delivery?.simulation && !delivery?.previewOnly) {
    if (delivery?.metric) limits.push('評価値は今回のデータと評価条件に限られます。別のデータでの性能は未確認です。');
    else if (delivery?.dynamic)
      limits.push(
        '同じ処理の再実行で確認できるのは再現性です。独立した検算の範囲は、別の方法で照合した項目に限られます。'
      );
    else if (delivery?.goals || delivery?.kind === 'analysis')
      limits.push('集計値の照合は記録した項目に限られます。集計方法の妥当性や解釈は原資料と照合してください。');
    else if (delivery?.format === 'text' && !delivery.convert)
      limits.push('文書の検査は構成と形式を中心に行います。要件の網羅性や事実関係は原資料と照合してください。');
    else if (delivery?.format === 'file' || delivery?.format === 'app')
      limits.push('動作の確認は検査した操作と条件に限られます。未検査の入力や環境での動作は未確認です。');
  }
  return limits;
}

// Read-only, deterministic advice for all strategies. Only the runtime can
// schedule work, switch models or change the run state.
export function observe(
  s: Run,
  {
    phase = 'verification',
    reports = [],
    work = [],
    stop,
    userChecks = [],
    enhancement,
    finding,
    buffer = 0
  }: ReviewInput = {}
): Advice {
  const {iterations} = s.plan.config,
    budget = workBudget(s);
  const remaining = budget - s.cost - s.reserved;
  const required = work.reduce((sum, item) => sum + item.ceiling, buffer);
  // A substantive finding can require repair without changing the fixed
  // checks or treating a model's judgment as another deterministic test.
  const failures = unmet(reports, userChecks);
  if (finding) failures.push(finding);
  const issues = failures.map(({name, target}) => {
    const task = s.plan.tasks.find(t => t.id === target);
    return {name, target: target ?? '', instance: task?.instance ?? task?.agent};
  });
  const last = s.observation;
  const previous = last?.rev === s.rev && last.phase === phase ? last.issues : [];
  const contains = (list: Finding[], item: Finding) => list.some(x => x.name === item.name && x.target === item.target);
  const repeated = issues.filter(i => contains(previous, i)).length;
  const resolved = previous.filter(i => !contains(issues, i)).length;
  const passed = reports.filter(r => r.ok).length;
  // A startup failure may hide an entire suite. Once it runs, even a
  // partially working page can have *more* failed checks than before.
  // Compare the best coverage reached, not just the latest failure count.
  const patience =
    iterations === null
      ? (s.briefing!.budgetPolicy.repairPatience ?? s.briefing!.budgetPolicy.manualPatience)
      : phase === 'verification' && s.plan.config.adaptive && s.briefing?.budgetPolicy.manualPatience;
  const progress =
    patience && s.repairProgress?.rev === s.rev && (phase === 'format' || phase === 'verification')
      ? s.repairProgress[phase]
      : undefined;
  const successes = passed + userChecks.filter(r => r.ok).length;
  const steps = reports.reduce((sum, item) => sum + (item.stepsPassed ?? 0), 0);
  const better =
    !progress ||
    successes > progress.successes ||
    (successes === progress.successes &&
      (steps > progress.steps || (steps === progress.steps && issues.length < progress.best)));
  const stalled = better ? 0 : progress.stalled + 1;
  if (!stop && !reports.length) stop = 'empty';
  if (!stop && issues.length) {
    if (!patience && iterations !== null && s.iteration >= iterations) stop = 'iterations';
    else if (required > remaining) stop = 'budget';
    else if (patience && stalled >= patience) stop = 'stalled';
    else if (!work.length) stop = 'unavailable';
  }
  const decision = stop ? 'stop' : issues.length ? 'improve' : enhancement ? 'enhance' : 'complete';
  const recipients = [...new Set(issues.map(i => i.instance || i.target))];
  const lines = [];
  if (phase === 'verification' && reports.length) lines.push(passed + '/' + reports.length + ' 試験合格');
  if (userChecks.length) lines.push('利用者視点 ' + userChecks.filter(r => r.ok).length + '/' + userChecks.length);
  if (resolved) lines.push(resolved + ' 件改善しました');
  if (repeated) lines.push(repeated + ' 件が再発または未解決です');
  if (patience && issues.length && progress)
    lines.push(
      better
        ? '検査が前進しました'
        : (phase === 'format' ? '応答形式の修正' : '修正') + 'で進展なし ' + stalled + ' / ' + patience + ' 回'
    );
  if (issues.length) lines.push(issues.map(i => i.name).join('、') + ' → ' + recipients.join('、'));
  if (decision === 'improve') lines.push('修正と再検証を推奨します');
  if (decision === 'improve')
    for (const job of work) {
      if (job.effort !== job.previousEffort)
        lines.push(job.task + ' effort ' + (job.previousEffort ?? '既定') + ' → ' + (job.effort ?? '既定'));
    }
  if (decision === 'complete')
    lines.push(
      reports.some(r => r.objective && !r.objective.achieved)
        ? '成果物の検査は完了しました。性能目標は未達です。'
        : '記録した検査に合格しました。'
    );
  if (decision === 'complete') lines.push(...verificationLimits(s));
  if (decision === 'enhance') lines.push('合格後の改善　' + enhancement);
  if (decision === 'complete' && s.qualityStop) lines.push(s.qualityStop);
  if (stop) lines.push(reasons[stop]);
  if (required) lines.push('必要額 ' + usd(required) + (buffer ? ' (うち査読・報告等 ' + usd(buffer) + ')' : ''));
  lines.push('残予算 ' + usd(remaining));
  return {
    phase,
    decision,
    stop,
    rev: s.rev,
    iteration: s.iteration,
    iterations,
    passed,
    total: reports.length,
    ...(patience && issues.length
      ? {progress: {...(better ? {best: issues.length, successes, steps} : progress), stalled, patience}}
      : {}),
    issues,
    userChecks,
    recipients,
    resolved,
    repeated,
    work,
    required,
    budget,
    spent: s.cost,
    reserved: s.reserved,
    remaining,
    shortfall: Math.max(0, required - remaining),
    text: lines.join(' · ')
  };
}

// A separate reporting query: use only current-revision evidence. A
// previous iteration's pass cannot certify work that was just revised.
export function observerAnswer(
  s: Run,
  source: number | undefined,
  interventions: ReportSources['interventions']
): ObserverReport {
  const advice = s.observation?.rev === s.rev && s.observation.iteration === s.iteration ? s.observation : null;
  const tested = s.done.includes('T5') && advice?.stop !== 'evidence';
  const checks = (original: Check[]) => ({
    total: original.length,
    passed: original.filter(r => r.ok).length,
    failures: original.filter(r => !r.ok).map(r => r.name)
  });
  const fixed = checks(tested ? s.reports : []);
  const user = checks(tested ? (s.userChecks ?? []) : []);
  const budget = s.plan.config.budget;
  const remaining = remainingWorkBudget(s);
  const verdict = advice?.decision ?? 'pending';
  let answer;
  if (advice) {
    const checks = fixed.total
      ? '検査は ' +
        fixed.passed +
        '/' +
        fixed.total +
        ' 件' +
        (user.total ? '、利用者視点は ' + user.passed + '/' + user.total + ' 件が合格です。' : 'が合格です。')
      : '';
    const result =
      verdict === 'complete'
        ? s.reports.some(r => r.ok && r.objective?.achieved === false)
          ? '成果物の検査は完了しました。性能目標は未達です。'
          : '記録した検査に合格しました。'
        : verdict === 'improve'
          ? '修正と再検証を提案します。必要な予約額は ' + usd(advice.required) + ' です。'
          : verdict === 'enhance'
            ? '追加評価と改善を提案します。再検査までの予約額は ' + usd(advice.required) + ' です。'
            : reasons[advice.stop ?? 'error'] + '。';
    answer = checks + (advice.resolved ? advice.resolved + ' 件を改善しました。' : '') + result;
  } else if (s.status === 'blocked') answer = '実行条件が整わないため、結果は確定していません。';
  else
    answer = tested
      ? '試験結果を受け取りました。監査の判定を待っています。'
      : 'この版の試験結果はまだ確定していません。';
  return {
    role: 'Observer',
    question: '検証結果と予算に問題はありますか？',
    source,
    answer,
    verdict,
    ...(tested && fixed.total ? {limits: verificationLimits(s)} : {}),
    fixed,
    user,
    improvementTarget: s.briefing?.budgetPolicy?.improvementTarget,
    improvements: [...(s.qualityHistory ?? [])],
    qualityStop: s.qualityStop,
    byApi: structuredClone(s.byApi ?? {}),
    ...(s.questionUsage ? {questionCost: s.questionUsage.spent} : {}),
    spent: s.cost,
    reserved: s.reserved,
    budget,
    remaining,
    interventions,
    issues: advice?.issues.map(i => i.name + ' → ' + (i.instance ?? i.target)) ?? [],
    stop: advice?.stop
  };
}
