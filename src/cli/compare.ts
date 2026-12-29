import type {Snapshot} from '../contracts/index.ts';
import {initialEstimate} from '../shared/metrics.ts';
import {authoredDocument} from '../shared/report-layout.ts';

// Describe what actually ran, not just the model allocation policy.
// Only metered calls belong here. Pending reservations remain unsettled
// and the audit event IDs retain the link to retries without any prompt text.
export function trialConditions({state: {plan, report}, events}: Snapshot) {
  const {catalog, config, delivery} = plan;
  const start = events.find(e => e.type === 'plan')?.definition;
  const reporter = plan.officers?.find(o => o.role === 'Reporter');
  const execution = plan.local
    ? 'local'
    : delivery.simulation
      ? 'simulation'
      : delivery.previewOnly
        ? 'preview'
        : catalog.live
          ? 'live'
          : 'mock';
  const usage = events
    .filter(e => e.type === 'usage' && e.model !== 'code')
    .map(e => ({
      seq: e.seq,
      rev: e.rev,
      iteration: e.iteration,
      task: e.task ?? null,
      instance: e.instance ?? null,
      purpose: e.purpose ?? null,
      api: e.api ?? null,
      system: e.system ?? null,
      model: e.model ?? null,
      effort: e.effort ?? null
    }));
  return {
    strategy: plan.resolved,
    execution,
    recipe: {
      // Record the opening estimate before any repair or change of assignment.
      initial: start
        ? {
            strategy: start.resolved,
            estimateUSD: initialEstimate(start) / 1e6,
            hasRankingSamples: start.tasks.some(t => t.ranking?.some(c => c.stats?.count))
          }
        : null,
      requestedStrategy: config.strategy,
      suggestedStrategy: plan.suggestedStrategy,
      taxonomyVersion: plan.taxonomyVersion,
      catalogVersion: catalog.version ?? null,
      category: plan.category,
      delivery: delivery.kind,
      reporter: {
        contract: reporter ? (reporter.document ? 'document' : 'checkpoint') : null,
        authored: !!(report && authoredDocument(report))
      },
      topology: plan.formation.topology,
      flow: plan.flow ?? null,
      fault: config.fault,
      decisions: config.decisions,
      allowJoins: config.allowJoins,
      budgetUSD: config.budget / 1e6,
      seconds: config.seconds,
      iterations: config.iterations,
      searches: plan.searches,
      usage
    }
  };
}

interface Trial {
  status: string;
  cost: number;
  toolCost: number;
  unsettled: number;
}

// The total already includes each charged tool call. Keep microdollars
// through aggregation, including the cost of unsuccessful attempts.
export function comparisonCosts(group: Trial[]) {
  const passed = group.filter(r => r.status === 'completed').length;
  const complete = passed > 0 && group.every(r => r.unsettled === 0);
  const perSuccess = (amount: number) => (complete ? amount / (passed * 1e6) : null);
  const total = group.reduce((n, r) => n + r.cost, 0);
  const tools = group.reduce((n, r) => n + r.toolCost, 0);
  return {
    passed,
    costPerSuccess: perSuccess(total),
    inferencePerSuccess: perSuccess(total - tools),
    toolPerSuccess: perSuccess(tools)
  };
}

// Summarize only audit fields published by the CLI. The raw event payloads
// and the individual model inputs stay out of the comparison file.
export function runSummary({state, events}: Snapshot) {
  return {
    status: state.status,
    checks: state.reports.filter(r => r.ok).length,
    total: state.reports.length,
    ms: state.ms,
    retries: events.filter(e => e.type === 'retry' && e.phase !== 'enhancement').length,
    improvements: events.filter(e => e.quality?.accepted).length,
    tokens: state.input + state.output,
    cost: state.cost,
    toolCost: events.reduce((n, e) => n + (e.type === 'usage' ? (e.toolCost ?? 0) : 0), 0),
    unsettled: state.reserved
  };
}

export type ComparisonResult = {id: string; mode: string} & ReturnType<typeof trialConditions> &
  ReturnType<typeof runSummary>;

export function summarizeComparison(results: readonly ComparisonResult[]) {
  const report = [...Map.groupBy(results, r => r.mode)].map(([mode, group]) => {
    const {passed, ...costs} = comparisonCosts(group);
    return {
      mode,
      strategy: [...new Set(group.map(r => r.strategy))].join(' / '),
      execution: [...new Set(group.map(r => r.execution))].join(' / '),
      status: [...new Set(group.map(r => r.status))].join(' / '),
      runs: group.length,
      passed,
      successRate: passed / group.length,
      avgMs: group.reduce((n, r) => n + r.ms, 0) / group.length,
      retries: group.reduce((n, r) => n + r.retries, 0),
      ...costs
    };
  });
  const interpretation =
    'mode は比較区分、strategy は選択した最終的な編成方式です。' +
    (new Set(results.map(r => r.strategy)).size === 1 ? 'すべて同じ編成方式のため、方式間の差は測れません。' : '') +
    (results.some(r => r.execution === 'preview' || r.execution === 'simulation')
      ? 'preview と simulation は作成を模擬し、成果物を生成しません。'
      : '') +
    'passed と successRate は実行の完了数と完了率です。成果物の品質や命題の達成は別に評価してください。';
  return {
    interpretation,
    scope:
      interpretation +
      'single は単一編成で共通モデル、uniform は共通モデル、fleet は担当別のモデル選択です。' +
      'execution の mock は模擬実行、local はローカル計算、live は実モデル設定です。' +
      'recipe.initial は開始時の編成方式・推定額・候補に対応した過去実績の有無です。' +
      'recipe.reporter は予定した執筆方式と文書の採用有無、recipe.usage は精算済みのモデル呼び出しです。完了単価には未完了分も含め、完了なしや未精算の場合は未確定です。' +
      '推計額は推論費とツール料(Web 検索)を含む USD 表示です。基盤費は含みません。未精算の予約額(unsettled)はマイクロドルです。モックの料金と使用量は合成値です。',
    report,
    results: results.map(({cost, toolCost, ...run}) => ({
      ...run,
      estimatedUSD: cost / 1e6,
      inferenceUSD: (cost - toolCost) / 1e6,
      toolUSD: toolCost / 1e6
    }))
  };
}
