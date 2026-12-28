import type {
  Binding,
  Catalog,
  Choice,
  Model,
  ModelReply,
  Prices,
  Selection,
  Task,
  Tokens,
  Usage
} from '../contracts/index.ts';
import {generationModels} from '../fleet/taxonomy.ts';
import {envelope} from '../workflows/workflow-schema.ts';
import {bindAgentModels} from './agent-models.ts';
import {selectEffort} from './effort.ts';

// Prices are USD per million tokens. Cost values are integer microdollars.
export function price(model: Prices, {input, output, cached = 0, write = 0}: Tokens) {
  const tokens = [input - cached - write, cached, write, output];
  const rates = [model.input, model.cached ?? model.input, model.write ?? model.input, model.output];
  // Sum whole-token charges at the catalog's decimal precision before
  // rounding once. A binary sum such as 7.000000000000001 would cost 8.
  const scale = 1_000_000;
  if (tokens.every(Number.isSafeInteger)) {
    const units = rates.map(rate => Math.round(rate * scale));
    if (units.every((unit, i) => Number.isSafeInteger(unit) && unit / scale === rates[i])) {
      const total = units.reduce((n, unit, i) => n + tokens[i] * unit, 0);
      if (Number.isSafeInteger(total)) return Math.ceil(total / scale);
    }
  }
  // Preserve fractional forecasts and finer rates without truncating them.
  return Math.ceil(rates.reduce((n, rate, i) => n + tokens[i] * rate, 0));
}

export function metered(
  model: Model,
  call: Pick<Binding, 'api'>,
  task: Pick<Task, 'webSearch' | 'toolCost'>,
  result: ModelReply,
  latencyMs: number
): Usage {
  const {input, output, cached = 0, write = 0} = result;
  if (![input, output, cached, write].every(n => Number.isSafeInteger(n) && n >= 0) || cached + write > input)
    throw Error('使用量不明');
  const decision = call.api === 'decisions';
  const toolCost = !decision && task.webSearch ? (task.toolCost ?? NaN) * (result.searchCalls ?? NaN) : 0;
  if (!Number.isSafeInteger(toolCost) || toolCost < 0) throw Error('検索の使用量不明');
  const cost = price(model, {input, output: decision ? 0 : output, cached, write}) + toolCost;
  const usage: Usage = {input, output, cached, write, latencyMs, toolCost, cost};
  if (!decision && task.webSearch) usage.searchCalls = result.searchCalls;
  if (!decision && task.webSearch && result.webActions) usage.webActions = result.webActions;
  if (
    !decision &&
    result.reasoningTokens !== undefined &&
    Number.isSafeInteger(result.reasoningTokens) &&
    result.reasoningTokens >= 0 &&
    result.reasoningTokens <= output
  )
    usage.reasoningTokens = result.reasoningTokens;
  return usage;
}

function evaluate(
  task: Task,
  model: Model,
  {preferred, seconds, budget, history, context, avoid, repairFrom}: Selection
): Choice {
  const {quality, skill, input, output} = task;
  const choice = selectEffort(task, model, repairFrom?.[task.id]);
  const {system, effort} = choice;
  const api = task.webSearch ? 'responses' : 'chat';
  // The Manager decides on a shell reservation only after model selection.
  // Use the latest matching generation sample from either eligible route.
  const shell = task.agentTools && model.tools && !task.refinement && !task.adjustments;
  const stats = history
    .filter(
      h =>
        h.agent === task.agent &&
        h.cap === task.cap &&
        h.model === model.id &&
        (!h.api || h.api === api || (shell && h.api === 'responses')) &&
        (h.system === undefined || (h.system ?? undefined) === system) &&
        (h.effort === undefined || (h.effort ?? undefined) === effort)
    )
    .sort((a, b) => (b.last ?? 0) - (a.last ?? 0))[0];
  const n = stats?.count ?? 0;
  const reasons: string[] = [];
  if (model.decisionOnly) reasons.push('判定専用');
  if (preferred && preferred !== model.id) reasons.push('指定外');
  if (model.quality < quality) reasons.push('必要品質 ' + quality + ' 未満');
  if (model.skills && !model.skills.includes(skill ?? '')) reasons.push('必要能力 ' + skill + ' が未登録');
  if ((model.inputs && !model.inputs.includes('text')) || (model.outputs && !model.outputs.includes('text')))
    reasons.push('テキスト入出力非対応');
  for (const kind of task.requiredInputs ?? []) {
    if (kind !== 'text' && !model.inputs?.includes(kind))
      reasons.push((kind === 'image' ? '画像' : 'PDF') + '入力非対応');
  }
  if (model.structured === false) reasons.push('構造化出力非対応');
  if (task.webSearch && !model.webSearch) reasons.push('Web 検索非対応');
  if (task.webSearch && (model.context ?? Infinity) < 132000 + (task.attachmentTokens ?? 0))
    reasons.push('検索文脈の上限不足');
  const {limit, contextBytes, inspectionBytes} = envelope(task);
  if (
    (model.context ?? Infinity) < context + (task.attachmentTokens ?? 0) + contextBytes + inspectionBytes + limit ||
    (model.outputLimit ?? Infinity) < limit
  )
    reasons.push('入力・出力上限不足');
  if (avoid?.[task.id]?.includes(model.id)) reasons.push('この実行で不合格');
  const reliability = ((stats?.passed ?? 0) + 4) / (n + 5);
  if (!preferred && n >= 3 && stats && stats.passed / n < 0.5) reasons.push('直近の合格率が50%未満');
  const ms = stats?.avgMs ?? null;
  if (ms !== null && ms > seconds * 1000) reasons.push('平均応答時間が上限超過');
  // Blend the first observations with the task profile to avoid overfitting one run.
  const measured = stats?.metered ?? (stats?.input != null ? n : 0);
  const weight = measured / (measured + 3);
  const blend = (fallback: number, observed?: number | null) => fallback * (1 - weight) + (observed ?? 0) * weight;
  const expected = {
    input: blend(input, stats?.input) + (task.attachmentTokens ?? 0),
    output: blend(output, stats?.output),
    cached: blend(0, stats?.cached),
    write: blend(0, stats?.write)
  };
  const cost = price(model, expected) + (task.toolCost ?? 0);
  if (cost > budget) reasons.push('予算超過');
  const expectedMs = ms ?? 1500;
  const score = (cost / reliability) * (1 + expectedMs / (seconds * 1000));
  return {id: model.id, quality: model.quality, ...choice, cost, score, reliability, stats, reasons};
}

function best<T extends Pick<Choice, 'id' | 'mismatch' | 'score' | 'reasons' | 'stats'>>(rows: T[]): T | undefined {
  return rows
    .filter(r => !r.reasons.length)
    .sort(
      (a, b) =>
        a.mismatch - b.mismatch ||
        a.score - b.score ||
        (a.stats?.avgMs ?? 1500) - (b.stats?.avgMs ?? 1500) ||
        a.id.localeCompare(b.id)
    )[0];
}

export function assignModels(tasks: Task[], catalog: Catalog, options: Selection) {
  const models = generationModels(catalog);
  const candidates = tasks.filter(t => t.quality > 0);
  for (const t of candidates) {
    t.ranking = models.map(m => evaluate(t, m, options));
  }
  const uniform = options.mode !== 'fleet';
  // In comparison modes one model must satisfy the entire workload.
  const common = uniform
    ? best(
        models.map(({id}, i) => {
          const rows = candidates.map(t => t.ranking![i]);
          return {
            id,
            mismatch: rows.reduce((sum, r) => sum + r.mismatch, 0),
            score: rows.reduce((sum, r) => sum + r.score, 0),
            reasons: rows.flatMap(r => r.reasons)
          };
        })
      )
    : undefined;
  for (const t of tasks) {
    if (!t.quality) {
      Object.assign(t, {
        model: 'code',
        cost: 0,
        reason: t.tool ? '登録済みの処理で「' + t.name + '」を実行します。' : '固定試験をコードで実行します'
      });
      continue;
    }
    const bid =
      t.auction && !uniform
        ? t
            .ranking!.filter(r => !r.reasons.length)
            .sort((a, b) => a.cost - b.cost || a.score - b.score || a.id.localeCompare(b.id))[0]
        : undefined;
    const choice = uniform ? t.ranking!.find(r => r.id === common?.id) : (bid ?? best(t.ranking!));
    t.model = choice?.id ?? null;
    t.system = choice?.system;
    t.effort = choice?.effort;
    t.effortReason = choice?.effortReason;
    t.cost = choice?.cost ?? 0;
    bindAgentModels(t, choice, catalog, options);
    t.reason = !choice
      ? '適合するモデルがありません'
      : options.preferred
        ? '指定モデルが要件を満たすことを確認しました'
        : uniform
          ? '全作業の条件を満たす共通モデルを使います'
          : bid
            ? '市場型で能力と応答時間の条件を満たした候補から、推計費用の低い順に選びました'
            : '必要品質 ' +
              t.quality +
              ' 以上・' +
              t.skill +
              ' に適合しています。応答方式、成功見込み、応答時間と推計費用を比較しました';
    if (choice?.mismatch) t.reason += '。利用可能な推論量に調整します';
    t.excluded = t
      .ranking!.filter(r => r !== choice)
      .map(
        r =>
          r.id +
          ' ' +
          (r.reasons.join('、') || (uniform ? '共通モデルの比較' : r.mismatch ? '応答方式の優先順' : '総合評価順'))
      );
  }
}
