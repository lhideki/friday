import type {Catalog, Observation, Plan, PlanOptions, Proposal} from '../contracts/index.ts';
import {dependencyGraph, formation} from '../fleet/formation.ts';
import {strategyBrief} from '../fleet/strategy-brief.ts';
import {taxonomy} from '../fleet/taxonomy.ts';
import {allocate} from './allocation.ts';
import {assignTasks, orderAssignments, validate} from './assignments.ts';
import {metadata} from './attachments.ts';
import {resolveMission} from './scope.ts';

export function plan(
  options: PlanOptions = {},
  registry = taxonomy.agents,
  catalog: Catalog = taxonomy.catalog,
  proposal: Proposal = {},
  history: Observation[] = [],
  avoid: Record<string, string[]> = {}
): Plan {
  const scope = resolveMission(options, catalog, proposal);
  const {delivery, dynamicTools, local, category, supported, researchOnly, writing, issues} = scope;
  const {mission, strategy, mode, model, budgetMode, attachments, iterations, fault} = scope.settings;
  const {resolved, single, allowJoins, autoReason, suggestedStrategy, reason} = scope.strategy;
  const {requested, researchers, researchReason} = scope.research;
  const {features, existing, explicitStrategy} = scope.classification;
  const {planning} = options;
  const {graph, combine, research, tasks, required, instances, assessFleet} = assignTasks(scope, registry, catalog);
  const {
    decisions,
    adaptive,
    rounds,
    autoSeconds,
    seconds,
    officers,
    budgetEstimate,
    budgetProjection,
    budget,
    estimate
  } = allocate(scope, tasks, catalog, history, avoid);
  if (supported) {
    issues.push(...validate(tasks, registry, required));
    if (research.some(t => !t.model)) issues.push('Web 検索対応モデルと予算を確認してください');
    for (const kind of ['image', 'pdf']) {
      if (tasks.some(t => !t.model && t.requiredInputs.includes(kind)))
        issues.push((kind === 'image' ? '画像' : 'PDF') + 'を扱えるモデルの適性・予算を確認してください');
    }
    if (planning && planning.spent > budget)
      issues.push(
        '設定した上限がこの下書きで発生した推定費を下回っています。上限を見直すか、リセットして新しい下書きで予算を指定してください。'
      );
    else if (estimate + (planning?.spent ?? 0) > budget) issues.push('初回の推計費用が予算を超えます');
    graph.push(...dependencyGraph(tasks));
  }
  const result: Plan = {
    config: {
      mission,
      strategy,
      mode,
      allowJoins,
      decisions,
      budget,
      budgetMode,
      iterations: rounds,
      autoIterations: iterations === undefined,
      dynamicTools,
      agentTools: scope.agentTools,
      assessFleet,
      ...(options.searchTopic ? {searchTopic: options.searchTopic} : {}),
      ...(requested ? {managerResearch: options.managerResearch} : {}),
      ...(planning ? {planning} : {}),
      ...(options.finalReview ? {finalReview: options.finalReview} : {}),
      ...(officers.length ? {languageRoles: true, approvedOfficers: officers} : {}),
      ...(adaptive ? {adaptive: true} : {}),
      seconds,
      autoSeconds,
      fault: local ? false : fault,
      model: local ? '' : model
    },
    local,
    ...(officers.length ? {officers} : {}),
    budgetEstimate,
    budgetProjection,
    resolved,
    reason,
    suggestedStrategy,
    explicitStrategy,
    autoReason,
    researchReason: combine
      ? '単一構成では総合担当が ' + researchers + ' 観点をまとめて1回で調査します。'
      : single && research.length
        ? '単一構成では総合担当が公開資料の調査を兼務します。'
        : researchReason,
    formation: formation(resolved, instances, features, graph, researchOnly),
    researchOnly,
    searches: research.length,
    taxonomyVersion: taxonomy.version,
    catalog: local ? {live: false, source: 'local', models: []} : catalog,
    category,
    delivery,
    attachments: metadata(attachments),
    constraints: [
      !local && catalog.live
        ? research.length
          ? '指定モデルと公開 Web 検索を許可'
          : '指定モデルへの送信のみ許可'
        : 'ローカルのみ',
      ...(delivery.notice ? [delivery.notice] : []),
      ...(delivery.format === 'file' ? ['成果物の検査はオフラインで実行'] : []),
      '試験定義の変更不可'
    ],
    assumptions: !supported
      ? ['計画のみ・実行対象外']
      : researchOnly
        ? ['公開資料の検索', '出典の形式を検査']
        : delivery.goals
          ? [delivery.name, '入力、計算結果、レポートの一致を検査']
          : writing
            ? [
                delivery.name,
                delivery.kind === 'analysis'
                  ? '数値列の集計を再計算して照合'
                  : delivery.convert
                    ? '元の行と列を変換後のデータと照合'
                    : delivery.previewOnly
                      ? 'モックでは担当と作業の流れを確認します。本文の生成には実モデルが必要です。'
                      : delivery.count
                        ? delivery.count + ' 件の回答を検査'
                        : '文書構成と形式を検査'
              ]
            : delivery.simulation
              ? [delivery.notice ?? delivery.goal]
              : [
                  '命題ごとに画面と動作を生成',
                  '単一ブラウザに保存',
                  ...(existing ? ['既存ファイルがなければ新規に生成します。'] : [])
                ],
    features,
    graph: graph.filter((e, i) => graph.findIndex(x => x.join() === e.join()) === i),
    tasks,
    estimate,
    issues,
    outputs: supported
      ? [
          ...(research.length ? [catalog.live ? '出典付き調査結果' : '模擬調査結果'] : []),
          ...(delivery.goals
            ? ['実測レポート(Markdown)', ...(delivery.downloads ?? []).map(d => d.file)]
            : writing
              ? [
                  delivery.previewOnly ? '模擬実行の記録(Markdown)' : '回答(Markdown)',
                  ...(delivery.file ? [delivery.file] : []),
                  ...(delivery.kind === 'analysis' ? ['集計表(CSV)'] : [])
                ]
              : researchOnly
                ? []
                : delivery.simulation
                  ? ['模擬実行の仕様']
                  : ['単体ファイル', '利用手順']),
          '試験結果'
        ]
      : []
  };
  result.observer = strategyBrief(result);
  if (proposal.flow) orderAssignments(result, proposal.flow);
  return result;
}
