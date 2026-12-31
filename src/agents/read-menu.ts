import type {ToolKind} from '../tools/operations/contract.ts';

export interface LocalTool {
  name: string;
  kind: ToolKind;
  signature: string;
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
