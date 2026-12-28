import {goalLabel} from '../tools/computation/prediction/data.ts';
import type {
  Advice,
  Check,
  Finding,
  ObserverReport,
  Plan,
  ReportSources,
  ReviewInput,
  Run,
  StrategyBrief
} from '../contracts/index.ts';
import {taxonomy} from '../fleet/taxonomy.ts';
import {limitFor} from '../fleet/scaling.ts';
import {workBudget} from '../runtime/consultations.ts';
import {money as usd} from '../shared/metrics.ts';
import {canJoin} from '../shared/roles.ts';
import {unmet} from './improvements.ts';

// Freeze the selected strategy's meaning at planning time. Replay always
// uses the recorded brief even when the local taxonomy has since changed.
export function strategyBrief(plan: Plan): StrategyBrief {
  const structure = taxonomy.structures[plan.resolved];
  const {topology, protocols} = plan.formation ?? structure;
  const tasks = plan.tasks.map(t => ({
    id: t.id,
    role: t.role,
    duty: t.duty,
    instance: t.instance ?? t.agent,
    deps: [...t.deps],
    ...(t.after ? {after: [...t.after]} : {})
  }));
  const joins = tasks.filter(t => t.deps.length > 1).map(t => t.deps.join(' + ') + ' → ' + t.id);
  const focus = [];
  const research = plan.formation?.research;
  if (plan.researchReason) focus.push(plan.researchReason);
  if (research) {
    const receiver = taxonomy.roles[research.recipient].name;
    focus.push(
      (research.count ? '調査結果' : '調査が必要な場合') +
        ' → ' +
        receiver +
        (research.shared ? '(総合担当が兼務)' : '')
    );
  }
  if (!tasks.length) {
    for (const id of protocols) focus.push(taxonomy.protocols[id].definition);
  } else {
    if (tasks.some(t => t.duty)) focus.push(structure.definition);
    if (plan.resolved === 'single') focus.push('総合担当1個体が作業を順次実行し、固定の検査ツールが結果を確認します。');
    else if (plan.researchOnly) focus.push('調査結果をすべて集め、出典を独立に検査します。');
    else if (plan.delivery?.goals) focus.push('必要な入力、計算の担当、実測値の根拠と独立した照合結果を確認します。');
    else if (plan.delivery?.format === 'text')
      focus.push('Manager が執筆と分析を委譲し、回答を編集して成果物の検査に渡します。');
    else if (tasks.find(t => t.id === 'T1')?.instance !== tasks.find(t => t.id === 'T4')?.instance)
      focus.push('設計と統合を別の Manager が担当し、兼務できない役割を分けます。');
    else focus.push('設計と統合は同じ Manager が担当し、実装を Worker に委譲します。');
    if (!canJoin(plan)) focus.push('役割の途中参加はありません。初期の担当が修正と改善を行います。');
    if (plan.flow) focus.push(plan.reason);
    if (plan.config.mode !== 'fleet' && !plan.local) focus.push('モデルを使う作業では、同じモデルを使用します。');
    if (plan.searches) focus.push('観点別の調査と検索回数を照合します。');
    for (const t of plan.tasks.filter(t => t.join))
      focus.push('途中参加　' + t.role + ' → ' + t.join?.targets?.join(' + ') + ' の引き渡しを確認します。');
    if (joins.length) focus.push('合流前の成果物を確認します。' + joins.join('、'));
    focus.push('固定検査の結果と残予算を照合します。');
  }
  const budgetPolicy = plan.observer?.budgetPolicy ?? structuredClone(taxonomy.roles.Observer.budget);
  // Older recorded policies predate separate pre-acceptance retry limits.
  const repairPatience = budgetPolicy.repairPatience ?? budgetPolicy.manualPatience;
  if (plan.config.iterations === null)
    focus.push(
      '最大反復は自動です。合格数と操作の進み具合を照合し、' +
        repairPatience +
        ' 回続けて進展がない場合は修正を終了します。'
    );
  if (plan.config.adaptive && !plan.local)
    focus.push('手動予算の範囲で改善案を検証し、効果の収束や次の費用を確保できない時点で終了します。');
  const fuzzy = plan.observer?.fuzzy ?? structuredClone(taxonomy.roles.UserReviewer.fuzzy);
  const recommended = plan.budgetEstimate?.recommended;
  const extended = !!(
    recommended &&
    budgetPolicy.extendedAtMultiple &&
    plan.config.mode === 'fleet' &&
    plan.config.budget >= recommended * budgetPolicy.extendedAtMultiple &&
    !plan.researchOnly &&
    tasks.length
  );
  const assess =
    plan.delivery?.metric &&
    budgetPolicy.reviews.includes('Reviewer') &&
    !plan.features.skipReviews?.includes('Reviewer');
  const adaptiveSearch = !!(assess && plan.config.adaptive);
  const targetTrials =
    adaptiveSearch && plan.delivery.dynamic && plan.delivery.metricGoal ? budgetPolicy.targetTrials : 0;
  const extendedSearch = !!(
    assess &&
    !plan.delivery.dynamic &&
    extended &&
    plan.delivery.assisted &&
    plan.config.iterations !== 1 &&
    budgetPolicy.improvementPasses
  );
  if (targetTrials && plan.delivery.metricGoal)
    focus.push(
      '目標は ' +
        goalLabel(plan.delivery.metricGoal) +
        ' です。開発用の各分割で達成できるまで、予算と時間の範囲で最大 ' +
        targetTrials +
        ' 件の異なる条件を検証します。最終評価用の正解は探索に使いません。'
    );
  else if (adaptiveSearch)
    focus.push(
      '開発用データの誤りを基に判定値やモデルの設定を変え、' +
        budgetPolicy.manualPatience +
        ' 案続けて最良値を更新できなければ探索を終えます。'
    );
  if (extendedSearch) focus.push('開発用データで正則化の強さを変えた候補も比較し、最終評価は一度だけ行います。');
  else if (extended && !plan.delivery?.goals) focus.push('推奨額に対して余裕があるため、追加の検査を行います。');
  return {
    strategy: plan.resolved,
    name: structure.name,
    definition: structure.definition,
    allowJoins: canJoin(plan),
    research,
    budgetPolicy,
    fuzzy,
    extended,
    extendedSearch,
    adaptiveSearch,
    targetTrials,
    workerLimit: plan.observer?.workerLimit ?? limitFor('Worker'),
    workerApproaches: [...(plan.observer?.workerApproaches ?? taxonomy.instances.worker.approaches)],
    topology: taxonomy.topologies[topology].name,
    protocols: protocols.map(id => taxonomy.protocols[id].name),
    roles: [...(plan.formation?.roles ?? structure.roles)],
    tasks,
    focus
  };
}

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
  empty: '試験結果がありません'
};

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
  if (phase === 'verification') lines.push(passed + '/' + reports.length + ' 試験合格');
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
        ? '成果物は検証済みです。性能目標は未達です。'
        : '完了条件を達成しました'
    );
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
  const tested = s.done.includes('T5');
  const checks = (original: Check[]) => ({
    total: original.length,
    passed: original.filter(r => r.ok).length,
    failures: original.filter(r => !r.ok).map(r => r.name)
  });
  const fixed = checks(tested ? s.reports : []);
  const user = checks(tested ? (s.userChecks ?? []) : []);
  const budget = s.plan.config.budget;
  const remaining = workBudget(s) - s.cost - s.reserved;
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
          : '完了条件を満たしました。'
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
