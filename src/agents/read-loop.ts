import type {OperationEvent, ReadingPosition} from '../tools/operations/contract.ts';
import {excerpt, locateReading} from '../tools/operations/readings.ts';

type Span = {start: number; end: number};
interface Row {
  index: number;
  argumentsJson?: string;
  data?: string;
  omitted: boolean;
  window?: ReturnType<typeof excerpt> | string;
  windows?: (ReturnType<typeof excerpt> | string)[];
  emptyArray?: true;
  recalledFor?: number;
}
interface Step {
  turn: number;
  calls: number;
  through: number;
  reviewed?: number[];
}
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

// Only the session can supply a new batch. Record its observation boundary,
// not an unexecuted request, the model's prose, a query or a tool response.
export function readLoop(request: string) {
  const steps: Step[] = [];
  return {
    clear() {
      steps.length = 0;
    },
    observe(input: {
      turn: number;
      calls: number;
      previous: number;
      events: OperationEvent[];
      rows: Row[];
      review?: ReadingPosition[];
      budget: number;
      kept: number[];
      shown: (index: number) => readonly Span[];
    }) {
      const {turn, calls, previous, events, rows, review, budget, kept, shown} = input;
      const viewed = review
        ?.filter(({index, offset}) => {
          const row = rows[index - 1];
          return (
            offset !== null &&
            row &&
            (row.windows ?? [row.window]).some(w => typeof w === 'object' && w.start <= offset && offset < w.end)
          );
        })
        .map(p => p.index);
      steps.push({turn, calls, through: events.length, ...(viewed?.length ? {reviewed: viewed} : {})});
      const readHistory = {steps, restored: [] as number[]};
      const fallback = () => (bytes(rows) + bytes({readHistory}) <= budget ? readHistory : undefined);

      // Keep fresh results, current review windows, pins, correction details
      // and the full arguments of every result. Only older *seen* text may
      // share space with other older observations from this session.
      const candidates = rows.flatMap((row, i) => {
        const {call, kind, result} = events[i];
        if (
          i >= previous ||
          kind !== 'read' ||
          !result.ok ||
          result.truncated ||
          !result.data.trim() ||
          !result.data.isWellFormed() ||
          row.window ||
          row.windows ||
          row.emptyArray ||
          row.recalledFor ||
          kept.includes(row.index) ||
          (row.argumentsJson !== undefined && row.argumentsJson !== call.argumentsJson)
        )
          return [];
        const ranges = shown(row.index);
        if (!ranges.length) return [];
        const chars = Array.from(result.data);
        // A shorter redisplay never revokes an earlier whole observation.
        // Otherwise keep the latest single span. Do not join disjoint views.
        const span = ranges.find(s => s.start === 0 && s.end === chars.length) ?? ranges.at(-1);
        if (!span || span.start < 0 || span.end <= span.start) return [];
        if (span.end > chars.length) return [];
        const missing = row.data === undefined;
        // A previous full result can donate some room only if it really was
        // shown in full. A prior excerpt must stay within its original span.
        if (
          !missing &&
          (row.data !== result.data || bytes(row.data) < 768 || span.start !== 0 || span.end !== chars.length)
        )
          return [];
        return [
          {
            i,
            missing,
            span,
            chars: chars.slice(span.start, span.end),
            length: chars.length,
            argumentsJson: call.argumentsJson
          }
        ];
      });
      const missing = candidates.filter(c => c.missing);
      if (!missing.length) return fallback();
      const donors = candidates.filter(c => !c.missing);
      const locate = locateReading(request);
      // Try the least intrusive arrangement first. Leave the original view
      // intact unless every affected observation keeps a usable exact span.
      for (const group of [missing, ...(donors.length ? [candidates] : [])]) {
        const trial = rows.map(r => ({...r}));
        const restored = missing.map(c => rows[c.i].index);
        const history = {steps, restored};
        const remaining = () => budget - bytes(trial) - bytes({readHistory: history});
        for (const c of group)
          Object.assign(trial[c.i], {argumentsJson: c.argumentsJson, data: undefined, omitted: true});
        let valid = true;
        for (const [j, c] of group.entries()) {
          const share = Math.floor(remaining() / (group.length - j));
          const part = excerpt(c.chars, locate(c.chars) ?? 0, share - 104);
          if (!part.data.trim() || Array.from(part.data).length < Math.min(48, c.chars.length)) {
            valid = false;
            break;
          }
          const start = c.span.start + part.start,
            end = c.span.start + part.end;
          const whole = start === 0 && end === c.length;
          const row = trial[c.i];
          row.omitted = !whole;
          if (whole) row.data = part.data;
          else row.window = {...part, start, end, length: c.length, excerpt: true};
        }
        if (valid && remaining() >= 0) {
          for (const {i} of group) Object.assign(rows[i], trial[i]);
          return history;
        }
      }
      return fallback();
    }
  };
}
