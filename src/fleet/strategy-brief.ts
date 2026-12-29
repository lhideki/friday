import type {Plan, StrategyBrief} from '../contracts/index.ts';
import {goalLabel} from '../shared/metric-labels.ts';
import {canJoin} from '../shared/roles.ts';
import {limitFor} from './scaling.ts';
import {taxonomy} from './taxonomy.ts';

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
