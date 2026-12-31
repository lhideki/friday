import {z} from 'zod';
import type {OperationContext, OperationEvent, ReadSnapshot} from './contract.ts';

const reference = z.strictObject({snapshot: z.string(), length: z.int().min(1).max(16000)});
const page = reference.extend({
  from: z.int().min(1).max(16000),
  data: z.string().min(1).max(16000),
  call: z.strictObject({name: z.string(), argumentsJson: z.string()})
});
export const firstPage = z.strictObject({
  ok: z.literal(true),
  truncated: z.literal(true),
  data: z.string().min(1).max(16000),
  page: reference
});

// Match the full unordered set, including cardinality. The selector
// may see fewer groups than the session if any argument was omitted.
export function matchesPageGroup(groups: OperationContext['pageGroups'], indices: number[]) {
  const unique = new Set(indices);
  return (
    unique.size === indices.length &&
    !!groups?.some(g => g.indices.length === indices.length && g.indices.every(i => unique.has(i)))
  );
}

// A cursor belongs to one observation in one session. It never enters the
// decision context. Identical calls at a different instant are not substitutes.
export function continuation(event: OperationEvent, ref: ReadSnapshot) {
  const {result, call} = event;
  if (event.kind !== 'read' || !result.ok || !result.truncated || !result.data.isWellFormed()) return;
  const width = Array.from(result.data).length;
  if (!width || width >= ref.length || result.data.length + ref.length - width > 16000) return;
  const remaining = (from: number) => ({from, length: ref.length, pages: Math.ceil((ref.length - from) / width)});
  event.more = remaining(width);
  return {
    request: () => ({...ref, call: {...call}, from: event.more!.from}),
    accept(response: unknown) {
      const parsed = page.safeParse(response);
      if (!parsed.success || !event.more) return false;
      const part = parsed.data;
      if (
        part.snapshot !== ref.snapshot ||
        part.length !== ref.length ||
        part.from !== event.more.from ||
        part.call.name !== call.name ||
        part.call.argumentsJson !== call.argumentsJson ||
        !part.data.isWellFormed()
      )
        return false;
      const size = Array.from(part.data).length;
      const end = part.from + size;
      if (
        size !== Math.min(width, ref.length - part.from) ||
        result.data.length + part.data.length + ref.length - end > 16000
      )
        return false;
      result.data += part.data;
      result.truncated = end < ref.length;
      if (result.truncated) event.more = remaining(end);
      else delete event.more;
      return true;
    }
  };
}
