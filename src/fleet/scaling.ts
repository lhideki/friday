import type {ActivePool, Features, Run, Task} from '../contracts/index.ts';
import type {Runtime} from '../runtime/runtime.ts';
import {dependencies, idleTask, priorityQueue} from './dispatch.ts';
import {isAgentTask} from './formation.ts';
import {taxonomy} from './taxonomy.ts';

const roleOf = (t: Task) => t.primaryRole ?? t.role;
export function limitFor(role: string, brief?: Run['briefing']) {
  const key = role.replace(/[A-Z]/g, (c, i) => (i ? '-' : '') + c.toLowerCase());
  const configured = taxonomy.instances[key]?.max ?? 1;
  return role === 'Worker' ? Math.min(brief?.workerLimit ?? configured, configured) : configured;
}

// An instance keeps its slot across dispatches until its own work settles.
export function readyBatch(s: Run) {
  const counts = new Map<string, number>(),
    tasks: Task[] = [],
    busy = new Set<string>();
  const serial = s.plan.formation?.dispatch?.sync === 'serial' || s.plan.resolved === 'single';
  const byId = new Map(s.plan.tasks.map(t => [t.id, t]));
  function occupy(t: Task) {
    busy.add(t.instance ?? t.agent);
    if (isAgentTask(t)) counts.set(roleOf(t), (counts.get(roleOf(t)) ?? 0) + 1);
  }
  for (const id of s.running ?? []) occupy(byId.get(id)!);
  for (const item of priorityQueue(s)) {
    const task = byId.get(item.task);
    // Optional candidates are reserved and dispatched only with their owner.
    if (!task || task.parallelFor || !idleTask(s, task) || !dependencies(task).every(id => s.done.includes(id)))
      continue;
    if (serial && busy.size) break;
    if (busy.has(task.instance ?? task.agent)) continue;
    if (isAgentTask(task) && (counts.get(roleOf(task)) ?? 0) >= limitFor(roleOf(task), s.briefing)) continue;
    occupy(task);
    tasks.push(task);
  }
  return tasks;
}

export function scale(runtime: Runtime, s: Run, tasks: Task[]) {
  const active = structuredClone(s.pool ?? {});
  for (const t of tasks.filter(isAgentTask))
    (active[roleOf(t)] ??= []).push({instance: t.instance ?? t.agent, task: t.id});
  updatePool(runtime, s, active, '着手できる作業数と同時稼働上限に合わせて起動します');
}

// Release each slot as its own invocation settles, even when other members
// of the batch are still waiting for a response.
export function release(runtime: Runtime, s: Run, t: Task) {
  const role = roleOf(t);
  if (!s.pool?.[role]?.some(m => m.task === t.id)) return;
  const active = {...s.pool, [role]: s.pool[role].filter(m => m.task !== t.id)};
  if (!active[role].length) delete active[role];
  updatePool(runtime, s, active, t.id + ' の処理が終了したため、担当個体を解放します');
}

function updatePool(runtime: Runtime, s: Run, active: ActivePool, reason: string) {
  const before = s.pool ?? {};
  const changes = [];
  for (const role of new Set([...Object.keys(before), ...Object.keys(active)])) {
    const from = before[role]?.length ?? 0,
      to = active[role]?.length ?? 0;
    const released = (before[role] ?? []).filter(prev => !active[role]?.some(now => now.task === prev.task));
    if (from !== to || released.length)
      changes.push({role, from, to, max: limitFor(role, s.briefing), instances: active[role] ?? [], released});
  }
  s.pool = active;
  if (!changes.length) return;
  runtime.record(s, 'scale', changes.map(c => c.role + ' ' + c.from + ' → ' + c.to).join(' / ') + ' · ' + reason, {
    agent: 'observer',
    active,
    changes,
    brief: s.briefEvent
  });
}

// The same five checks are covered at any size. Partition independent
// perspectives rather than duplicating the walkthrough or model requests.
const views = [
  {name: '初回表示と利用条件', checks: [0, 1]},
  {name: '利用手順と再確認', checks: [2, 3]},
  {name: '表示幅と使い方', checks: [4]}
];

export function reviewSize(mission: string, features: Features) {
  const mobile = /スマホ|スマートフォン|モバイル|狭い画面|携帯|mobile/i.test(mission);
  const recovery = /取消|取り消|誤操作|やり直|入力ミス|復帰|再表示|削除/.test(mission);
  const desired = 1 + Number(recovery || !!features.operations?.length) + Number(mobile);
  return Math.min(desired, limitFor('UserReviewer'));
}

export function divideReview(count: number) {
  const groups = count === 1 ? [views] : count === 2 ? [[views[0], views[2]], [views[1]]] : views.map(v => [v]);
  return groups.map((group, i) => ({
    id: 'U' + (i + 1),
    instance: 'user-reviewer-' + (i + 1),
    ordinal: i + 1,
    copies: count,
    name: group.length === 3 ? '利用者視点の評価' : group.map(v => v.name).join('・'),
    files: ['usability-' + (i + 1) + '.json'],
    checkIndices: group.flatMap(v => v.checks),
    // UI-only perspectives may reuse their findings after a storage repair.
    deps: group.includes(views[1]) ? ['T2', 'T3'] : ['T2'],
    after: ['T3']
  }));
}
