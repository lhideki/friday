import type {Stages} from '../contracts/index.ts';

// Resolve only the producers needed for the requested artifacts. A mission
// may select goals, but cannot supply a handler, path or permission.
export function resolveWork<T extends {files: string[]; needs?: string[]}>(
  goals: string[],
  contracts: T[],
  provided: string[] = []
): T[] {
  const owners = new Map<string, T>(),
    ready = new Set(provided),
    visiting = new Set<T>(),
    order: T[] = [];
  for (const contract of contracts) {
    for (const name of contract.files) {
      if (owners.has(name) || ready.has(name)) throw Error('成果物の担当が競合しています。' + name);
      owners.set(name, contract);
    }
  }
  function visit(name: string) {
    if (ready.has(name)) return;
    const producer = owners.get(name);
    if (!producer) throw Error('成果物を作成する能力がありません。' + name);
    if (visiting.has(producer)) throw Error('成果物の依存関係が循環しています。' + name);
    visiting.add(producer);
    for (const dependency of producer.needs ?? []) visit(dependency);
    visiting.delete(producer);
    order.push(producer);
    for (const file of producer.files) ready.add(file);
  }
  for (const name of goals) visit(name);
  return order;
}

// Ordinary app and document stages also publish contracts. Preserve their
// stable event IDs and model envelopes when deriving edges from the files.
export function stageGraph(stages: Stages, sequence: 'parallel' | 'serial' | 'handoff' = 'parallel') {
  const contracts = Object.entries(stages).map(([id, [name, cap, deps, files, quality, input, output, options]]) => {
    const needs = deps.flatMap(d => stages[d][3]);
    return {id, name, cap, needs, files, quality, input, output, ...options};
  });
  const order = resolveWork(stages.T5[3], contracts);
  const owners = new Map<string, string>();
  return order.map((step, i) => {
    const deps = [...new Set(step.needs.map(file => owners.get(file)!))];
    const previous = order[i - 1]?.id;
    // A shared time slot alone does not make an earlier result an input.
    // Keep real transfers (e.g. artifact facts) in the invalidation graph.
    const extra = previous && !deps.includes(previous);
    if (sequence === 'handoff' && extra) deps.push(previous);
    for (const file of step.files) owners.set(file, step.id);
    return {...step, deps, ...(sequence === 'serial' && extra ? {after: [previous]} : {})};
  });
}
