import type {LocalProgram, OperationPlan, Shortfall, ToolKind, Writer} from './contract.ts';

type Limits = LocalProgram['limits'];
export type Routes = ReadonlyMap<string, ReadonlySet<string>>;

// A declared route only says a read might be possible. Each exact action
// still needs host approval, a usable read and a fresh journal entry.
export function requirements(
  goal: OperationPlan,
  allowed: ReadonlyMap<string, ToolKind>,
  writer: Writer | undefined,
  routes: Routes | undefined
): Shortfall | undefined {
  const {required, changes, reads} = goal;
  if ((!changes && !reads) || new Set(required).size !== required.length) return {kind: 'plan'};
  const kinds = new Set(allowed.values());
  if (!kinds.has('read') || (changes && !kinds.has('change')) || required.some(id => !allowed.has(id)))
    return {kind: 'tool'};
  const writes = required.filter(id => allowed.get(id) === 'change');
  if (writes.length > changes || required.filter(id => allowed.get(id) === 'read').length > reads)
    return {kind: 'plan'};
  if (!changes) return;
  if (!writer?.principal?.trim() || typeof writer.approve !== 'function' || typeof writer.lookup !== 'function')
    return {kind: 'permission'};
  if (!routes) return;
  if (!writes.length) return {kind: 'plan'};
  if (!routes.size || writes.some(id => !routes.has(id))) return {kind: 'permission'};
  if (writes.some(id => !routes.get(id)!.size) || ![...routes.values()].some(route => route.size))
    return {kind: 'readback'};
  return undefined;
}

export function minimumFor(changes: number, pending: number, information: number, latestChecked: boolean) {
  // Each write requires a before/after inspection. Recheck all earlier
  // targets; if a later observation intervened, also recheck the last.
  const finalReads = Math.max(0, changes - Number(pending > 0 || (latestChecked && !information)));
  return {calls: information + pending * 3 + finalReads, turns: Math.ceil(information / 3) + pending + 1};
}

export function shortage(needed: Limits, remaining: Limits): Shortfall | undefined {
  for (const kind of ['changes', 'calls', 'turns'] as const) {
    const required = needed[kind],
      available = remaining[kind];
    if (required > available) return {kind, required, available};
  }
  return undefined;
}
