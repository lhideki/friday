import type {Exchange, Files, Run, Task} from '../contracts/index.ts';
import {taxonomy} from './taxonomy.ts';

// Coordination duties never replace the registered producer, file allowlist,
// reviewer independence or tool capability. The same artifact graph runs
// under every organization. Pure research retains its citation checker.
const specialized = (strategy: string) => !['hierarchical', 'single'].includes(strategy);
const separated = (a: string, b: string) =>
  taxonomy.roles[a].separateFrom?.includes(b) || taxonomy.roles[b].separateFrom?.includes(a);

export function assignDuties(strategy: string, tasks: Task[]) {
  if (!specialized(strategy)) return;
  const {name, researchTo, roles, protocols, definition, workAs, mergeAs = researchTo} = taxonomy.structures[strategy];
  const production = roles.find(
    role => taxonomy.roles[role].group === 'production' && taxonomy.roles[role].actor === 'agent'
  );
  const [first, second = first] = workAs ?? [production ?? researchTo];
  for (const t of tasks) {
    if (t.id === 'T5' || t.webSearch || t.tool === 'assess') continue;
    t.duty = t.id === 'T1' ? researchTo : t.id === 'T4' ? mergeAs : t.id === 'T2' ? first : second;
    t.cooperation = name + ' · ' + taxonomy.roles[t.duty!].name + '　' + definition;
    if (protocols.includes('contractNet')) t.auction = true;
  }
  const merge = tasks.find(t => t.id === 'T4');
  if (!merge) return;
  // The same capability profile may serve the lead and merge tasks. A
  // conflict of duties (e.g. bidder/auctioneer) requires separate instances.
  if (separated(researchTo, mergeAs)) merge.instance = merge.agent + '-merge';
  const contributors = tasks.filter(t => t.duty && merge.deps.includes(t.id));
  if (contributors.length)
    merge.cooperation += ' 分担　' + contributors.map(t => t.name + '＝' + taxonomy.roles[t.duty!].name).join('、');
}

// A local agreement concerns delivery contracts, never the truth of model
// prose. Record the exact revision of every input. Do not copy user data or
// undecided model output into another agent's context.
export function coordinate(s: Run, target: Task, files: Files): Exchange | undefined {
  const {resolved, formation, tasks, researchOnly} = s.plan;
  if (!specialized(resolved) || target.id !== (researchOnly ? 'T5' : 'T4')) return;
  const participants = tasks.filter(t => target.deps.includes(t.id));
  const receipts = participants.map(t => {
    const source = s.results[t.id];
    if (!s.done.includes(t.id) || !source || !t.files.every(f => Object.hasOwn(files, f)))
      throw Error('合流に必要な成果がありません。');
    return {task: t.id, owner: t.instance, duty: t.duty ?? t.role, source, cap: t.cap};
  });
  const producers = participants.filter(t => !t.join && t.tool !== 'assess');
  const messages: Exchange['messages'] = [];
  function send(a: Task, b: Task, protocol: string) {
    messages.push({from: a.id, to: b.id, protocol, source: s.results[a.id]});
  }
  if (formation.protocols.includes('peerReview')) {
    // Compare the contracts in both directions. Only the manifest is
    // exchanged here; the actual outputs go to the authorized consumer.
    for (const a of producers)
      for (const b of producers)
        if (a !== b) {
          if (a.files.some(f => b.files.includes(f))) throw Error('分担した成果物が競合しています。');
          send(a, b, 'peerReview');
        }
  }
  if (formation.topology === 'isolated' && producers.some(t => t.prior))
    throw Error('独立回答の合流前に別の回答を参照しています。');
  const route = formation.protocols.find(p => !['peerReview', 'delegation', 'review'].includes(p)) ?? 'review';
  for (const task of participants) send(task, target, route);
  const groups = Object.groupBy(receipts, row =>
    resolved === 'holarchy'
      ? (taxonomy.concepts[row.cap]?.parent ?? row.cap)
      : resolved === 'congregation'
        ? row.cap
        : row.duty
  );
  const branches = Object.entries(groups).map(([group, rows]) => ({group, tasks: (rows ?? []).map(r => r.task)}));
  const text =
    taxonomy.structures[resolved].name +
    ' · ' +
    formation.protocols.map(id => taxonomy.protocols[id].name).join(' / ') +
    '　' +
    receipts.length +
    ' 件の成果と担当を照合しました。';
  return {strategy: resolved, receipts, messages, branches, text};
}
