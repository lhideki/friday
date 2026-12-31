import type {PageSize} from './read-sizing.ts';
import type {ToolKind} from '../tools/operations/contract.ts';

export interface LocalTool {
  name: string;
  kind: ToolKind;
  signature: string;
  // Public inclusive bounds on read inputs, for the selector only. Use
  // comma-separated signatures with name:int or name?:integer fields.
  // The host remains responsible for validating each request.
  // An optional parameter may have a public static default. It is a hint
  // for the selector, never a value to inject into an invocation.
  readIntegerRanges?: readonly {argument: string; minimum: number; maximum: number; publicDefault?: number}[];
  // Public optional count for a bounded read, explicitly identified by
  // the host. Never infer it from a tool or argument name.
  readPageSize?: string;
  // Optional upper bound on the Unicode code points of one direct
  // page. Only for suggesting how many records to try in another range.
  readPageCharacters?: number;
  // Only for correcting or narrowing a read. No additional permission.
  readHelp?: string;
  // Short host description, charged to the existing menu allowance.
  readPurpose?: string;
  // Optional public explanation of required inputs for the first
  // selection. Do not promote post-failure help to this audience.
  readInputs?: string;
  // Explicit opt-in for showing argument help for nearby reads. This key
  // is local to the host and never part of a model or dispatcher request.
  readGroup?: string;
}

// Copy just the primitive fields of an explicit declaration. A malformed
// group cannot make one of its ranges look like the only constraint.
function publicRanges(tool: LocalTool) {
  const ranges = tool.readIntegerRanges;
  if (tool.kind !== 'read' || !Array.isArray(ranges) || !ranges.length || typeof tool.signature !== 'string') return;
  const integer = new Map<string, 'required' | 'optional' | false>();
  for (const field of tool.signature.split(',').map(s => s.trim())) {
    const name = field.split(/[?:]/, 1)[0].trim();
    const match = /^[A-Za-z_][A-Za-z0-9_]*(\?)?:int(?:eger)?$/.exec(field);
    integer.set(name, !integer.has(name) && !!match && (match[1] ? 'optional' : 'required'));
  }
  if (ranges.length > integer.size) return;
  const result: [string, string, number, number][] = [];
  const defaults: [string, string, number][] = [];
  const size: unknown = Object.getOwnPropertyDescriptor(tool, 'readPageSize')?.value;
  let page: PageSize | undefined;
  for (const item of ranges) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
    const {argument, minimum, maximum} = item;
    if (!integer.get(argument) || !Number.isSafeInteger(minimum) || !Number.isSafeInteger(maximum) || minimum > maximum)
      return;
    result.push([tool.name, argument, minimum, maximum]);
    if (integer.get(argument) === 'optional') {
      if (size === argument && minimum >= 1 && minimum < maximum) {
        page = {name: tool.name, argument, minimum, maximum};
        const limit: unknown = Object.getOwnPropertyDescriptor(tool, 'readPageCharacters')?.value;
        if (typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0) page.characters = limit;
      }
      const value: unknown = Object.getOwnPropertyDescriptor(item, 'publicDefault')?.value;
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum) {
        defaults.push([tool.name, argument, value]);
        if (page && page.argument === argument) page.publicDefault = value;
      }
    }
    integer.delete(argument);
  }
  return {result, defaults, page};
}

export function readBoundsFor(tools: readonly LocalTool[]) {
  const groups = tools.map(publicRanges);
  const readBounds = groups.flatMap(group => group?.result ?? []);
  if (!readBounds.length) return;
  const bytes = Buffer.byteLength(JSON.stringify({readBounds}));
  const readDefaults = groups.flatMap(group => group?.defaults ?? []);
  const defaultBytes = readDefaults.length ? Buffer.byteLength(JSON.stringify({readDefaults})) : 0;
  const sizes = groups.flatMap(group => (group?.page ? [group.page] : []));
  return {readBounds, bytes, readDefaults, defaultBytes, sizes};
}

function note(value: string | undefined, bytes: number) {
  if (
    typeof value !== 'string' ||
    value.length > bytes ||
    Buffer.byteLength(value) > bytes ||
    !value.isWellFormed() ||
    /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(value)
  )
    return;
  return value.trim() || undefined;
}

// Keep all signatures and the reserved readback allowance. An optional
// layer is shown as a whole or omitted. No preference by menu order.
export function readMenu(tools: readonly LocalTool[], directory: string[][], room: number) {
  const groups = new Map<string, string>();
  const hints = new Map<string, string>();
  const all = directory.map((entry, i) => {
    const t = tools[i];
    if (t.kind !== 'read') return entry;
    const group = t.readGroup;
    if (typeof group === 'string' && /^[a-zA-Z0-9_.-]{1,64}$/.test(group)) groups.set(t.name, group);
    const purpose = note(t.readPurpose, 512);
    if (!purpose) return entry;
    const help = note(t.readHelp, 1024);
    if (help) hints.set(t.name, help);
    return [...entry, purpose];
  });
  if (all.every((row, i) => row === directory[i])) return;
  const size = (list: string[][]) => Buffer.byteLength(JSON.stringify(list));
  const left = Math.min(4096, room) - (size(all) - size(directory));
  if (left < 0) return;
  const details = all.map((row, i) => {
    const hint = row.length === 4 && row[0] === 'read' && note(tools[i].readInputs, 512);
    return hint ? [...row, hint] : row;
  });
  const extra = size(details) - size(all);
  const opening = extra > 0 && extra <= left ? details : undefined;
  // Only use differences in public, displayed notes for otherwise
  // identical signatures in the same host-defined group. Group keys
  // and hidden argument descriptions never enter the selection.
  const meanings = new Map<string, string>();
  const ambiguous = opening?.some(([kind, name, signature, , inputs]) => {
    const group = groups.get(name);
    if (kind !== 'read' || !group || !inputs || typeof signature !== 'string' || !signature.trim()) return false;
    const key = JSON.stringify([group, signature]);
    const previous = meanings.get(key);
    meanings.set(key, inputs);
    return previous !== undefined && previous !== inputs;
  });
  const reads = all.filter(([kind]) => kind !== 'change');
  function alternatives(source: string[]) {
    if (left <= 0 || !source.length) return;
    const group = groups.get(source[0]);
    if (!group || source.some(name => groups.get(name) !== group)) return;
    const view = reads.map(row => {
      const name = row[1],
        help = hints.get(name);
      return groups.get(name) === group && !source.includes(name) && help ? [...row, help] : row;
    });
    const extra = size(view) - size(reads);
    return extra > 0 && extra <= Math.min(left, 1200) ? view : undefined;
  }
  return {all, opening, ambiguous, reads, alternatives};
}
