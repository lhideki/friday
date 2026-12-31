import type {Binding, Catalog, Configuration, ModelJob, Selection, Task} from '../contracts/index.ts';
import {levels} from './effort.ts';

// Persist the permission at initial planning. Older runs with a pinned
// model or a common-model comparison were approved for generation only.
export const decisionsEnabled = (config: Partial<Configuration>) =>
  config.decisions ?? (config.mode === 'fleet' && !config.model);

// Each instance can serve several tasks. Bind models by operation on each
// task, retaining the generation fields for older saved assignments.
export function bindAgentModels(
  task: ModelJob,
  choice: {id: string; cost: number; effort?: string; effortReason?: string} | undefined,
  catalog: Catalog,
  options: Pick<Selection, 'context' | 'budget' | 'disableDecisions' | 'history'>
) {
  task.models = {};
  if (!choice) return;
  const api = task.webSearch ? 'responses' : 'chat';
  const generation = {
    purpose: 'generation',
    api,
    system: 'system2',
    model: choice.id,
    effort: choice.effort,
    effortReason: choice.effortReason,
    expected: choice.cost
  };
  task.models.generation = generation;
  // A pin or a common model selects the generator. System 1 always uses
  // a separate Decisions request, even if both bindings have the same ID.
  if (!task.focus || options.disableDecisions) return;
  // Include only explicitly supported, discoverable endpoints. The same
  // model ID can have different skills and prices on different APIs.
  const candidates = catalog.models.filter(
    m =>
      m.decisions && (!m.inputs || m.inputs.includes('text')) && (!m.context || m.context >= (options.context ?? 3200))
  );
  const rows = candidates
    .map(m => {
      const stats = options.history?.find(
        h => h.agent === task.agent && h.cap === task.cap && h.model === m.id && h.api === 'decisions'
      );
      const input = Math.ceil(stats?.input ?? 150 + Math.max(0, (options.context ?? 3200) - 3200) / 2);
      return {model: m.id, input, expected: Math.ceil(input * m.input), stats};
    })
    .filter(r => !r.stats || r.stats.count < 3 || r.stats.passed / r.stats.count >= 0.5);
  const best = rows.sort((a, b) => a.expected - b.expected || (a.stats?.avgMs ?? 0) - (b.stats?.avgMs ?? 0))[0];
  if (!best || best.expected + choice.cost > options.budget) return;
  task.models.decision = {
    purpose: 'decision',
    api: 'decisions',
    system: 'system1',
    model: best.model,
    effort: null,
    effortReason: 'Decisions API は推論量を指定しません。',
    focus: task.focus,
    input: best.input,
    expected: best.expected
  };
  task.cost = generation.expected + best.expected;
}

export function generationFor(task: Task, shell = false): Binding {
  const binding = task.models?.generation ?? {
    purpose: 'generation',
    api: task.webSearch ? 'responses' : 'chat',
    model: task.model ?? '',
    system: task.system,
    effort: task.effort,
    effortReason: task.effortReason,
    expected: task.cost
  };
  // A shell turn includes its optional follow-up. Keep the transport fixed
  // across the quote, independent audit and any change of reasoning effort.
  return shell ? {...binding, api: 'responses'} : binding;
}

// Configure the second call only inside the same agent. The model, its
// supported levels and the output cap were pinned before the first call.
export function applyFocus(task: Task, catalog: Catalog, result?: {apply?: boolean}) {
  const generation = generationFor(task);
  if (!result?.apply) return generation;
  const allowed = catalog.models.find(m => m.id === generation.model)?.efforts ?? [];
  const step = levels.indexOf(generation.effort ?? '');
  const higher =
    !task.effortLimited &&
    step >= 0 &&
    levels.find((level, i) => i > step && level !== 'high' && allowed.includes(level));
  return {
    ...generation,
    effort: higher || generation.effort,
    effortReason:
      (task.effortLimited ? '推論量を抑え、' : '判定結果を受けて') + '「' + task.focus + '」を重点確認します。'
  };
}

// A local host may reserve the next read decision independently. Use
// the same policy as a focused generation, up to one supported step
// from the actual call. Never undo an earlier budget intervention.
export function readRecoveryEffort(task: Task, catalog: Catalog, call: Pick<Binding, 'model' | 'effort' | 'system'>) {
  if (task.effortLimited || !call.effort || !levels.includes(call.effort)) return;
  const pinned = generationFor(task);
  if (
    pinned.model !== call.model ||
    pinned.effort !== call.effort ||
    pinned.system !== 'system2' ||
    (call.system !== undefined && call.system !== 'system2')
  )
    return;
  const model = catalog.models.find(m => m.id === call.model);
  if (
    !model?.tools ||
    !model.structured ||
    model.decisionOnly ||
    !model.systems?.includes('system2') ||
    !model.efforts?.includes(call.effort)
  )
    return;
  const next = applyFocus(task, catalog, {apply: true}).effort;
  return next && levels.indexOf(next) === levels.indexOf(call.effort) + 1 ? next : undefined;
}

// Leave room for executable output inside the original token limit. A
// Decisions response can still change the focus but cannot raise this cap.
export function limitOutputEffort(
  task: Task,
  catalog: Catalog,
  effortReason = '処理の出力と検証の余裕を確保するため、推論量を下げます。'
) {
  const generation = generationFor(task);
  const allowed = catalog.models.find(m => m.id === task.model)?.efforts ?? [];
  const effort = allowed.includes('low') ? 'low' : allowed.includes('none') ? 'none' : null;
  if (!effort || !task.models?.generation || !generation.effort) return false;
  task.effortLimited = true;
  if (levels.indexOf(generation.effort) <= levels.indexOf(effort)) return false;
  task.models.generation = {...generation, effort, effortReason};
  Object.assign(task, {effort, effortReason});
  return true;
}

export const focusInstruction = (task: Pick<ModelJob, 'focus'>) =>
  '\n重点確認　' + task.focus + '。仕様、操作権限、出力形式の制約を優先してください。';
