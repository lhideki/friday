import type {CallDemand, LimitShortfall, LocalProgram, OperationPlan, Shortfall, ToolKind, Writer} from './contract.ts';

export const sessionLimits = Object.freeze({calls: 16, changes: 6, turns: 8});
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
  if (changes > 1 && writer.preflight === 'shared') {
    const common = [...routes.get(writes[0])!].some(name => writes.every(id => routes.get(id)!.has(name)));
    if (!common) return {kind: 'readback'};
  }
  return undefined;
}

export function demandFor(
  changes: number,
  pending: number,
  information: number,
  latestChecked: boolean,
  shared = false
): CallDemand {
  // Each write requires a before/after inspection. Recheck all earlier
  // targets; if a later observation intervened, also recheck the last.
  // In shared mode the host requires one fresh read of all targets
  // after the final decision, including the last target.
  const finalReads =
    shared && changes > 1 ? 1 : Math.max(0, changes - Number(pending > 0 || (latestChecked && !information)));
  return {information, changes: pending, stateChecks: 2 * pending, rechecks: finalReads, preparation: 0, pages: 0};
}

export function minimumFor(
  changes: number,
  pending: number,
  information: number,
  latestChecked: boolean,
  shared = false
) {
  const demand = demandFor(changes, pending, information, latestChecked, shared);
  return {
    calls: Object.values(demand).reduce((sum, count) => sum + count, 0),
    turns: Math.ceil(information / 3) + pending + 1
  };
}

// Upper bounds for the compact opening. One first read (or a plan),
// subsequent batches of at most three, one decision per proposal and a
// final decision. Unknown arguments may require extra preparation later.
export function openingCapacity(calls: number, turns: number, changes: number, prepare: boolean, shared = false) {
  const capacity = [];
  for (let n = 0; n <= Math.min(changes, sessionLimits.changes); n++) {
    const cost = minimumFor(n, n, 0, false, shared).calls;
    const more = turns - n - 2;
    const free = Math.min(calls - cost, 1 + 3 * more);
    capacity.push({
      changes: n,
      protectedCalls: cost,
      extraChecks: prepare && !shared ? Math.max(0, n - 1) : 0,
      maxInformation: more < 0 || free < (n === 0 ? 1 : 0) ? null : free
    });
  }
  return capacity;
}

export function shortages(needed: Limits, remaining: Limits): LimitShortfall[] {
  const issues: LimitShortfall[] = [];
  for (const kind of ['changes', 'calls', 'turns'] as const) {
    const required = needed[kind],
      available = remaining[kind];
    if (required > available) issues.push({kind, required, available});
  }
  return issues;
}

export function shortage(needed: Limits, remaining: Limits): Shortfall | undefined {
  return shortages(needed, remaining)[0];
}
