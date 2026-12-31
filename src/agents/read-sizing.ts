import type {OperationEvent} from '../tools/operations/contract.ts';
import {key, normalize} from '../tools/operations/checks.ts';

export type PageSize = {
  name: string;
  argument: string;
  minimum: number;
  maximum: number;
  publicDefault?: number;
  characters?: number;
};

// With no estimate of item weight, start near the geometric mean. This
// balances the two possible size ratios without guessing an item count
// from a record, a task, a parameter name or a previous target.
function between(minimum: number, upper: number) {
  return Math.max(minimum, Math.min(upper - 1, Math.round(Math.sqrt(minimum * upper))));
}

// Heuristic for the *next* segment, not a completeness test. Use only a
// visible full list or single-list envelope of the requested length. Count
// the entire envelope against a direct page, even when some fields are fixed.
function expansion(data: string, used: number, maximum: number, characters?: number) {
  if (!characters || !Number.isSafeInteger(characters) || characters <= 0 || !data.isWellFormed()) return;
  let doc: unknown;
  try {
    doc = JSON.parse(data);
  } catch {
    return;
  }
  if (!doc || typeof doc !== 'object') return;
  const lists = Array.isArray(doc) ? [doc] : Object.values(doc).filter(Array.isArray);
  if (lists.length !== 1 || lists[0].length !== used) return;
  const estimated = Math.floor((characters / Array.from(data).length) * used);
  const count = Math.min(estimated, maximum, Math.round(Math.sqrt(used * maximum)));
  return count > used ? count : undefined;
}

// Recommendations only. A different count changes the query. It is never
// a continuation, a dispatched operation or proof that the scope was met.
export function planReadSizes(
  limits: readonly PageSize[],
  events: readonly OperationEvent[],
  rows: readonly {argumentsJson?: string; data?: string}[],
  room: number
) {
  if (!limits.length || room <= 0 || events.some(e => e.kind === 'change')) return;
  const probe: [string, string, number][] = [];
  const narrow: [number, string, number][] = [];
  const expand: [number, string, number][] = [];
  for (const {name, argument, minimum, maximum, publicDefault, characters} of limits) {
    // The host's admissible range may exceed what a given target serves.
    // A smaller public default is a starting point, never a service limit.
    const middle = between(minimum, maximum);
    const initial =
      publicDefault !== undefined &&
      Number.isSafeInteger(publicDefault) &&
      publicDefault >= minimum &&
      publicDefault < middle
        ? publicDefault
        : middle;
    const indices = events.flatMap((e, i) => (e.kind === 'read' && e.call.name === name ? [i] : []));
    if (!indices.length) {
      probe.push([name, argument, initial]);
      continue;
    }
    // No comparison with a hidden set of arguments or an inferred default.
    if (indices.some(i => rows[i]?.argumentsJson !== events[i].call.argumentsJson)) continue;
    const attempted = new Set(indices.map(i => key(events[i].call)));
    for (const i of indices) {
      const {call, result, more} = events[i];
      if (!result.ok || more) continue;
      const source = normalize(call);
      if (!source || source.argumentsJson !== call.argumentsJson) continue;
      const args: Record<string, unknown> = JSON.parse(source.argumentsJson);
      const used = Object.hasOwn(args, argument) ? args[argument] : undefined;
      if (typeof used !== 'number' || !Number.isSafeInteger(used) || used < minimum || used > maximum) continue;
      if (!result.truncated) {
        if (
          i !== indices.at(-1) ||
          rows[i].data !== result.data ||
          indices.some(j => {
            const r = events[j].result;
            return !r.ok || r.truncated;
          })
        )
          continue;
        const larger = expansion(result.data, used, maximum, characters);
        // Do not immediately undo the precaution on a short page. An
        // explicit, successful larger read is stronger evidence of capacity.
        if (larger) {
          const next = initial < middle && used <= initial ? Math.min(initial, larger) : larger;
          if (next > used) expand.push([i + 1, argument, next]);
        }
        continue;
      }
      if (used === minimum) continue;
      const count = between(minimum, used);
      const candidate = normalize({name, argumentsJson: JSON.stringify({...args, [argument]: count})});
      if (!candidate || candidate.argumentsJson.length > 3400 || attempted.has(key(candidate))) continue;
      attempted.add(key(candidate));
      narrow.push([i + 1, argument, count]);
    }
  }
  if (!probe.length && !narrow.length && !expand.length) return;
  const readSizing = {probe, narrow, ...(expand.length ? {expand} : {})};
  return Buffer.byteLength(JSON.stringify({readSizing})) <= room ? readSizing : undefined;
}
