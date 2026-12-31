import {z} from 'zod';
import type {OperationEvent} from '../tools/operations/contract.ts';
import {sessionLimits} from '../tools/operations/plan.ts';
import {parseSelection} from './selection-json.ts';

const index = z.int().min(1).max(sessionLimits.calls);
const proposal = z.strictObject({
  turn: z.int().min(1).max(sessionLimits.turns),
  sources: z.array(index).min(1).max(sessionLimits.calls),
  quotes: z.array(z.strictObject({index, find: z.string().min(1).max(96)})).max(3)
});
const parameters = z.toJSONSchema(proposal, {target: 'draft-7'});
delete parameters.$schema;
export const handoffName = 'select_sources';
const tool = {
  type: 'function' as const,
  name: handoffName,
  strict: true as const,
  description:
    '依頼への回答に必要な根拠がそろった場合だけ、今回の turn と出典番号 sources を選びます。全文を確認した whole 以外は quotable の今回見えている原文で一意の語句を quotes に指定します。引用不要なら空配列です。回答担当が原文を照合して回答を作成します。',
  parameters
};

export interface ReadHandoff {
  tool: typeof tool;
  turn: number;
  whole: number[];
  quotable: number[];
  bytes: number;
  // The complete batch must be a single proposal. No operation is executed.
  encode(calls: readonly {name: string; arguments: string}[]): string | undefined;
}

interface Display {
  turn: number;
  current: ReadonlyMap<number, readonly {start: number; end: number}[]>;
  events: readonly OperationEvent[];
  quotes: boolean;
  final: boolean;
  room: number;
  signal: AbortSignal;
}

// A previously complete reading may have disappeared from the current
// display or become an excerpt. Offer only what can be selected now.
export function readHandoff({turn, current, events, quotes, final, room, signal}: Display) {
  const whole = new Set<number>(),
    quotable = new Set<number>();
  for (const [index, spans] of current) {
    const event = events[index - 1];
    if (
      !event ||
      event.kind !== 'read' ||
      !event.result.ok ||
      event.result.truncated ||
      !event.result.data.isWellFormed()
    )
      continue;
    const length = Array.from(event.result.data).length;
    if (spans.some(p => p.start === 0 && p.end === length)) whole.add(index);
    if (quotes && spans.length) quotable.add(index);
  }
  return offer(turn, whole, quotable, final, room, signal);
}

// Capture numbers only. Never expose a lookup on hidden text. The normal
// decision parser resolves quotations, checks visibility and binds exact
// ranges to the original events.
function offer(
  turn: number,
  whole: Set<number>,
  quotable: Set<number>,
  final: boolean,
  room: number,
  signal: AbortSignal
) {
  if (!whole.size && !quotable.size) return;
  const offered = {tool: structuredClone(tool), turn, whole: [...whole], quotable: [...quotable]};
  const bytes = Buffer.byteLength(JSON.stringify(offered));
  if (bytes > room) return;
  let active = true;
  const question: ReadHandoff = {
    ...offered,
    bytes,
    encode(calls) {
      if (!active || signal.aborted || !Array.isArray(calls) || calls.length !== 1) return;
      const c = calls[0];
      if (
        !c ||
        typeof c !== 'object' ||
        Reflect.ownKeys(c).length !== 2 ||
        Object.getOwnPropertyDescriptor(c, 'name')?.value !== handoffName
      )
        return;
      const args: unknown = Object.getOwnPropertyDescriptor(c, 'arguments')?.value;
      if (typeof args !== 'string' || Buffer.byteLength(args) > 24000) return;
      let value: unknown;
      try {
        value = parseSelection(args);
      } catch {
        return;
      }
      const parsed = proposal.safeParse(value);
      if (!parsed.success || parsed.data.turn !== turn) return;
      const {sources, quotes} = parsed.data;
      if (new Set(sources).size !== sources.length) return;
      const focus = quotes.map(p => ({...p, turn}));
      for (const p of focus) {
        if (!p.find.isWellFormed() || !p.find.trim() || !sources.includes(p.index) || !quotable.has(p.index)) return;
      }
      if (sources.some(i => !whole.has(i) && !focus.some(p => p.index === i))) return;
      return JSON.stringify({outcome: 'ready', sources, focus, ...(final ? {} : {actions: [], extension: []})});
    }
  };
  return {
    question,
    close() {
      active = false;
    }
  };
}
