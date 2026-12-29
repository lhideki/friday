import type {Binding, Model, ModelReply, Prices, Task, Tokens, Usage} from '../contracts/index.ts';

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
