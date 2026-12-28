import type {LiveTrace, TraceKind} from '../contracts/index.ts';

type Row = LiveTrace & {closed: boolean};
const rowLimit = 80;
const feedLimit = 240;

// This is transient telemetry, not a second journal. It cannot drive tools,
// playback, reservations or model context. Bounded even for long missions.
export class LiveTraceBuffer {
  #runs = new Map<string, Row[]>();
  #next = 1;
  add(run: string, anchor: number, ms: number, agent: string, task: string, kind: TraceKind, text: string) {
    if (!text) return;
    if (!this.#runs.has(run)) {
      if (this.#runs.size >= 4) this.#runs.delete(this.#runs.keys().next().value!);
      this.#runs.set(run, []);
    }
    const feed = this.#runs.get(run)!;
    const cleaned = text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ');
    const push = (value: string, closed: boolean) => {
      const id = this.#next++;
      const row = {id, revision: id, anchor, ms, agent, task, kind, text: value, closed};
      feed.push(row);
      if (feed.length > feedLimit) feed.shift();
      return row;
    };
    if (kind === 'tool') {
      if (cleaned.trim()) push(Array.from(cleaned.replace(/\n/g, ' ')).slice(0, rowLimit).join(''), true);
      return;
    }
    // Parallel agents can alternate deltas without fragmenting each other's rows.
    // A different committed event, trace kind or newline starts a new row.
    let row = feed.findLast(item => item.agent === agent && item.task === task);
    if (row && (row.anchor !== anchor || row.kind !== kind || row.closed)) row = undefined;
    const lines = cleaned.split('\n');
    for (const [index, line] of lines.entries()) {
      if (index > 0 && row) {
        row.closed = true;
        row = undefined;
      }
      const points = Array.from(line);
      let offset = 0;
      while (offset < points.length) {
        if (!row) {
          const chunk = points.slice(offset, offset + rowLimit).join('');
          offset += rowLimit;
          if (chunk.trim()) row = push(chunk, false);
          continue;
        }
        const capacity = rowLimit - Array.from(row.text).length;
        if (!capacity) {
          row.closed = true;
          row = undefined;
          continue;
        }
        row.text += points.slice(offset, offset + capacity).join('');
        row.ms = ms;
        row.revision = this.#next++;
        offset += capacity;
      }
    }
  }
  read(run: string, after: number): LiveTrace[] {
    return (this.#runs.get(run) ?? [])
      .filter(row => row.revision > after)
      .sort((a, b) => a.revision - b.revision)
      .map(({closed: _closed, ...row}) => row);
  }
  delete(run: string) {
    this.#runs.delete(run);
  }
  clear() {
    this.#runs.clear();
  }
}
