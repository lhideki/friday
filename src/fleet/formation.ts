import type {Attachment, Features, Formation, Instruction, Member, Task} from '../contracts/index.ts';
import {forTask, inputRequirements} from '../planning/attachments.ts';
import {assignmentName, onDemandRoles, primaryRole, roleLabel} from '../shared/roles.ts';
import {dispatchPolicy} from './dispatch.ts';
import {taxonomy} from './taxonomy.ts';

function organizationGraph(structure: string): string[][] {
  const {topology, roles} = taxonomy.structures[structure];
  if (structure === 'federated')
    return [
      ['group-a-lead', 'group-a', '委譲'],
      ['group-b-lead', 'group-b', '委譲'],
      ['group-a-lead', 'group-b-lead', '仕様同期']
    ];
  if (structure === 'swarm')
    return [
      ['peer-a', 'peer-b', '相互評価'],
      ['peer-b', 'peer-a', '相互評価']
    ];
  if (structure === 'single') return [];
  if (structure === 'hierarchical') return [['lead', 'worker', '委譲']];
  const [a, b, c] = roles;
  switch (topology) {
    case 'multiParent':
      return [
        [a, c, '案件の指示'],
        [b, c, '職能の指示'],
        [a, roles[3], '調整'],
        [b, roles[3], '調整']
      ];
    case 'star':
      return [
        [a, b, '公告'],
        [b, a, '入札'],
        [a, c, '割当']
      ];
    case 'mesh':
      return [
        [a, b, '協議'],
        [a, c, '協議'],
        [b, c, '協議']
      ];
    case 'isolated':
      return [
        [a + '-1', b, '独立案'],
        [a + '-2', b, '独立案']
      ];
    default:
      return roles.slice(1).map((role, index) => [roles[index], role, index ? '連携' : '調整']);
  }
}

function designRole(id: string) {
  if (id === 'lead') return 'Manager';
  if (id.endsWith('-lead')) return 'Delegate';
  if (id.startsWith('peer-')) return 'Proposer';
  if (id.startsWith('group-') || id === 'worker') return 'Worker';
  return id.replace(/-\d+$/, '');
}

export function designGraph(structure: string, perspectives: string[] = []) {
  const graph: string[][] = organizationGraph(structure);
  const recipient = taxonomy.structures[structure].researchTo;
  const ids = [...new Set(graph.flatMap(([a, b]) => [a, b]))].filter(id => designRole(id) === recipient);
  if (ids.length)
    perspectives.forEach((topic, i) => {
      const recipients = structure === 'swarm' ? ids : [ids[i % ids.length]];
      for (const id of recipients) graph.push(['Researcher-' + (i + 1), id, topic]);
    });
  return graph;
}

export const isAgentTask = (t: Task) => !!t.quality || (!!t.tool && t.role !== 'Verifier');

export function targeted(task: Task, target: string) {
  return (
    isAgentTask(task) &&
    (target === 'role:' + task.role ||
      target === 'role:' + (task.primaryRole ?? task.role) ||
      (task.duty && target === 'role:' + task.duty) ||
      target === (task.instance ?? task.agent))
  );
}

export function dependencyGraph(tasks: Task[]) {
  const graph: string[][] = [];
  for (const t of tasks)
    for (const id of t.deps) {
      const source = tasks.find(x => x.id === id);
      if (!source || source.instance === t.instance) continue;
      const label = source.webSearch
        ? '調査結果'
        : source.join
          ? source.name
          : t.join
            ? '支援依頼'
            : t.id === 'T4'
              ? '成果返却'
              : t.id === 'T5'
                ? '検証依頼'
                : '委譲';
      if (!graph.some(edge => edge[0] === source.instance && edge[1] === t.instance))
        graph.push([source.instance, t.instance, label]);
    }
  for (const t of tasks) {
    if (!t.parallelFor) continue;
    const owner = tasks.find(x => x.id === t.parallelFor);
    if (owner) graph.push([t.instance, owner.instance, '候補の比較']);
  }
  return graph;
}

// Count distinct recipients per role, including specialists with different skills.
export function numberByRole(instances: Member[]) {
  for (const instance of instances) {
    const peers = instances.filter(i => i.role === instance.role);
    instance.ordinal = peers.indexOf(instance) + 1;
    instance.count = peers.length;
  }
  return instances;
}

function designInstances(graph: string[][]) {
  const ids = new Set(graph.flatMap(([a, b]) => [a, b]));
  return numberByRole(
    [...ids].map(id => {
      const role = designRole(id);
      const {definition, group} = taxonomy.roles[role];
      return {id, role, label: roleLabel(role), definition, group, tasks: [], example: true, addressable: false};
    })
  );
}

// An instance may own several tasks. Its identity is stable across retries.
export function bindInstances(tasks: Task[], instructions: Instruction[] = [], attachments: Attachment[] = []) {
  const instances = new Map<string, Member & {roles: string[]}>();
  for (const t of tasks) {
    t.instance ??= t.agent;
    const role = primaryRole(t);
    t.label = roleLabel(role);
    const instance: Member & {roles: string[]} = instances.get(t.instance) ?? {
      id: t.instance,
      agent: t.agent,
      role,
      label: t.label,
      tasks: [],
      roles: [],
      addressable: isAgentTask(t) && !!t.role
    };
    instance.tasks.push(t.id);
    if (!instance.roles.includes(t.role)) instance.roles.push(t.role);
    if (t.duty && !instance.roles.includes(t.duty)) instance.roles.push(t.duty);
    if (t.primaryRole && !instance.roles.includes(t.primaryRole)) instance.roles.push(t.primaryRole);
    instances.set(instance.id, instance);
    t.instructions = instructions.filter(i => targeted(t, i.target)).map(i => i.message);
    const refs = t.tool ? [] : forTask(t.id, attachments, t.useSource);
    Object.assign(t, inputRequirements(refs));
    if (t.instructions.length) t.attachmentTokens += Buffer.byteLength(JSON.stringify(t.instructions));
  }
  const roster = numberByRole([...instances.values()]);
  for (const member of roster) {
    const name = assignmentName(member, tasks);
    if (name) member.behavior = name;
  }
  return roster;
}

export function formation(
  resolved: string,
  instances: Member[],
  features: Features,
  graph: string[][],
  researchOnly: boolean
): Formation {
  const {topology, protocols, roles, stage, researchTo} = taxonomy.structures[resolved];
  const roster = instances.length ? instances : designInstances(graph);
  const activeRoles = instances.length
    ? instances.flatMap(i => i.roles ?? [i.role])
    : [...roles, ...roster.map(i => i.role)];
  const count = roster.filter(i => (i.roles ?? [i.role]).includes('Researcher')).length;
  const common = taxonomy.commonRoles;
  return {
    topology,
    stage,
    dispatch: dispatchPolicy(topology, protocols),
    roles: [...new Set([...common.always, ...activeRoles])],
    onDemand: onDemandRoles(taxonomy, resolved),
    research: {
      count,
      recipient: researchOnly && instances.length ? 'CitationChecker' : researchTo,
      shared: resolved === 'single'
    },
    protocols:
      features.compact && resolved === 'hierarchical' && roster.some(i => i.role === 'Worker' && i.tasks.length > 1)
        ? ['delegation', ...(count > 1 ? ['fanOutIn'] : []), 'sequential', 'review']
        : protocols,
    instances: roster
  };
}
