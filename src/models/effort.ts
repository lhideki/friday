import type {Model} from '../contracts/index.ts';

// Friday deliberately uses a small subset of the levels a provider may
// support. They guide reasoning, never replace a token or spending limit.
export const levels = ['none', 'low', 'medium', 'high'];
// The endpoint identifies the operation. A generation with reasoning
// disabled is still a generation, never a Decisions call.
export const systemsFor = (model: Pick<Model, 'decisions' | 'decisionOnly'>) => [
  ...(model.decisions ? ['system1'] : []),
  ...(model.decisionOnly ? [] : ['system2'])
];

export function validEfforts(values: unknown) {
  return (
    Array.isArray(values) &&
    values.length > 0 &&
    new Set(values).size === values.length &&
    values.every(value => levels.includes(value))
  );
}

export function selectEffort(
  task: {
    preferredEffort?: string;
    cap?: string;
    evidenceLimit?: number;
    instructions?: string[];
    requiredInputs?: string[];
  },
  model: Model,
  previous?: {effort?: string | null}
) {
  const allowed = levels.filter(level => model.efforts?.includes(level));
  if (!allowed.length) {
    return {system: 'system2', mismatch: 0, effortReason: '推論量の指定が未登録のため提供元の既定を使用します'};
  }
  const routine = task.preferredEffort === 'none';
  let target = task.preferredEffort ?? 'low';
  let reason = routine ? '定型作業では速度と費用を優先します' : '調査・設計に必要な推論を有効にします';
  if (target === 'high') {
    reason = '計画、統合、監査、報告では役割別の推論量を優先します';
  } else if (task.cap === 'cap.design' && task.evidenceLimit) {
    target = 'medium';
    reason = '調査結果と命題の整合を確認します';
  } else if (task.instructions?.length || task.requiredInputs?.some(k => k === 'image' || k === 'pdf')) {
    target = routine ? 'low' : 'medium';
    reason = task.instructions?.length ? '個別指示と仕様の整合を確認します' : '添付資料を読み取って仕様に反映します';
  }
  if (previous?.effort && levels.includes(previous.effort)) {
    const index = levels.indexOf(previous.effort);
    if (target !== 'high') target = levels[Math.min(index + 1, levels.indexOf('medium'))];
    reason = '検証で未達のため修正時の推論を強化します';
  }
  const effort = allowed.find(level => levels.indexOf(level) >= levels.indexOf(target)) ?? allowed[allowed.length - 1];
  if (previous?.effort === effort) reason = '検証で未達のため、利用できる範囲で推論量を維持します';
  else if (previous?.effort && levels.indexOf(effort) < levels.indexOf(previous.effort))
    reason = '代替モデルで利用できる最大の推論量を使用します';
  else if (effort !== target) reason += '。モデルの対応範囲に調整します';
  return {system: 'system2', effort, effortReason: reason, mismatch: Number(effort !== target)};
}
