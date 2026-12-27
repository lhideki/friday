import {strategyBrief} from '../agents/observer.ts';
import type {Plan, Run, Task} from '../contracts/index.ts';
import type {Runtime} from '../runtime/runtime.ts';
import {assignmentName, canJoin, primaryRole} from '../shared/roles.ts';
import {take} from './dispatch.ts';
import {bindInstances, dependencyGraph, numberByRole} from './formation.ts';
import {limitFor, release, scale} from './scaling.ts';
import {taxonomy} from './taxonomy.ts';

// The work contract determines whether independent proposals make sense.
// A wave shares only the last completed assessment and uses distinct agents.
function canSplit(plan: Plan, owner: Task) {
  return (
    canJoin(plan) &&
    plan.formation.dispatch.sync !== 'serial' &&
    primaryRole(owner) === 'Worker' &&
    !!owner.quality &&
    !owner.webSearch &&
    !owner.parallelFor
  );
}

export function workerCapacity(s: Run, owner: Task) {
  if (!s.briefing?.allowJoins || !s.briefing.workerLimit || !canSplit(s.plan, owner)) return 1;
  const other = s.plan.tasks.filter(t => t.id !== owner.id && s.running.includes(t.id) && primaryRole(t) === 'Worker');
  return Math.max(1, limitFor('Worker', s.briefing) - other.length);
}

// Individual instructions outlive a revision. A slot is recreated only
// when there is another comparison and the new quote fits the budget.
export function candidateSlot(owner: Task, target: string, plan: Plan) {
  if (!canSplit(plan, owner)) return;
  const ordinal = Number(target.slice(owner.agent.length + 1));
  if (
    Number.isInteger(ordinal) &&
    ordinal >= 2 &&
    ordinal <= (plan.observer?.workerLimit ?? 1) &&
    target === owner.agent + '-' + ordinal
  )
    return ordinal;
  return undefined;
}

// A candidate has a private scratch result. It cannot publish files, order
// tools, acquire a new capability or reuse another instance's instructions.
function candidate(owner: Task, ordinal: number, perspective: string): Task {
  return {
    ...owner,
    id: 'W' + ordinal,
    parallelFor: owner.id,
    instance: owner.agent + '-' + ordinal,
    perspective,
    name: '別案の作成と検証',
    models: structuredClone(owner.models),
    agentTools: false,
    files: [],
    optionalFiles: [],
    deps: [...owner.deps]
  };
}

// A fresh view is priced and independently audited before it becomes
// observable. Reuse an existing slot rather than adding a card per trial.
export function proposeWorkers(s: Run, owner: Task, width: number) {
  if (!Number.isInteger(width) || width < 2 || width > workerCapacity(s, owner))
    throw Error('Worker の並列数が実行条件を超えています。');
  const preferred = (s.instructions ?? []).flatMap(i => candidateSlot(owner, i.target, s.plan) ?? []);
  const slots = new Set([...preferred, ...Array.from({length: width - 1}, (_, i) => i + 2)]);
  const approaches = s.briefing?.workerApproaches ?? taxonomy.instances.worker.approaches;
  const siblings = [...slots].slice(0, width - 1).map(n => candidate(owner, n, approaches[n - 1]));
  const additions = bindInstances(siblings, s.instructions);
  const ids = new Set(siblings.map(t => t.id));
  const tasks = s.plan.tasks.filter(t => !ids.has(t.id));
  const index = tasks.indexOf(owner);
  if (index < 0 || siblings.some(t => tasks.some(other => other.instance === t.instance)))
    throw Error('Worker の担当が重複しています。');
  tasks.splice(index + 1, 0, ...siblings);
  const members = s.plan.formation.instances.map(m => ({...m}));
  for (const member of additions) {
    if (!members.some(m => m.id === member.id)) members.push({...member, joined: true});
  }
  for (const m of numberByRole(members)) {
    if (m.role === 'Worker') m.behavior = m.id === owner.instance ? approaches[0] : assignmentName(m, tasks);
  }
  const plan: Plan = {
    ...s.plan,
    tasks,
    formation: {...s.plan.formation, instances: members},
    graph: dependencyGraph(tasks),
    estimate: tasks.reduce((sum, t) => sum + t.cost, 0)
  };
  plan.observer = strategyBrief(plan);
  const stage = {...s, plan, briefing: plan.observer, done: s.done.filter(id => !ids.has(id))};
  return {stage, siblings};
}

export function startWorkers(runtime: Runtime, s: Run, siblings: Task[], batch: number) {
  if (!siblings.length) return;
  const deliveries = siblings.map(t => take(s, t));
  s.running.push(...siblings.map(t => t.id));
  scale(runtime, s, siblings);
  for (const [i, t] of siblings.entries()) {
    runtime.record(s, 'start', t.perspective + 'を開始しました。', {
      task: t.id,
      instance: t.instance,
      agent: t.agent,
      model: t.model,
      effort: t.effort,
      system: t.system,
      batch,
      dependencies: t.deps,
      ...deliveries[i]
    });
  }
}

export function finishWorker(runtime: Runtime, s: Run, t: Task, result: string) {
  if (!t.parallelFor || !s.running.includes(t.id)) throw Error('並列作業の担当を確認できません。');
  s.inflight = s.inflight.filter(id => id !== t.id);
  s.done.push(t.id);
  s.results[t.id] = s.id + '-' + (s.seq + 1);
  runtime.record(s, 'finish', result, {
    task: t.id,
    agent: t.agent,
    instance: t.instance,
    batch: s.batches[t.id],
    model: t.model,
    system: t.system,
    effort: t.effort
  });
  s.running = s.running.filter(id => id !== t.id);
  release(runtime, s, t);
}
