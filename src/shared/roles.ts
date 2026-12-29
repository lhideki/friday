import type {Configuration, Member, Plan, Registry, RunEvent, Task} from '../contracts/index.ts';

// The server and the dashboard each load the same role dictionary. Look
// up a role again on replay so old executor nicknames cannot become titles.
let definitions: Record<string, {name: string}> = {};
export function configureRoles(roles: Record<string, {name: string}>) {
  definitions = roles;
}

export function roleName(role: string) {
  return Object.hasOwn(definitions, role) ? definitions[role].name : role;
}

export function roleLabel(role: string) {
  const name = roleName(role);
  return name && name !== role ? role + ' / ' + name : (role ?? '未割当');
}

export const byInstance = (t: Task) => t.instance ?? t.agent;

// Resolve the assignment at this event, before a replan or another worker
// can take over. Tool proposals are reviewed by the owner of the design.
export function eventTask(plan: Plan, event: RunEvent) {
  return plan.tasks.find(t => t.id === (event.task === 'TOOLREVIEW' ? 'T1' : event.task));
}

// Single can only cover additional duties already assigned to its one executor.
export function onDemandRoles({commonRoles, agents}: Registry, strategy: string) {
  return commonRoles.onDemand.filter(role => strategy !== 'single' || agents.solo.also?.includes(role));
}

// A generalist may research, write and review without changing identity.
export const primaryRole = (t: Pick<Task, 'primaryRole' | 'role'>) =>
  t.primaryRole ?? (t.role === 'Tool' ? 'Verifier' : t.role);

// The role identifies the agent. The assignment explains its contribution
// in this revision, including a search perspective or a split walkthrough.
export function assignmentName(member: Member, tasks: Task[]) {
  if (!((member.count ?? 1) > 1)) return;
  const jobs = tasks.filter(t => (t.instance ?? t.agent) === member.id);
  const names = [...new Set(jobs.map(t => t.perspective || t.name).filter(Boolean))];
  return names.join('・') || undefined;
}

export type MemberIdentity = Pick<Member, 'id' | 'role' | 'count' | 'ordinal' | 'behavior'>;
export function memberLabel(member: MemberIdentity, withId = true) {
  const number = (member.count ?? 1) > 1 ? ' ' + member.ordinal + '/' + member.count : '';
  return (
    roleLabel(member.role) +
    number +
    (member.behavior ? ' · ' + member.behavior : '') +
    (withId ? ' · ' + member.id : '')
  );
}

// Replayed plans can predate the switch. Single always keeps its one executor.
export const canJoin = ({resolved, config}: {resolved?: string; config: Partial<Configuration>}) =>
  resolved !== 'single' && config.strategy !== 'single' && config.mode !== 'single' && config.allowJoins !== false;
