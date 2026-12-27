import type {LiveTrace, TraceKind} from '../contracts/index.ts';

// This is transient telemetry, not a second journal. It cannot drive tools,
// playback, reservations or model context. Bounded even for long missions.
export class LiveTraceBuffer {
  #runs = new Map<string, LiveTrace[]>();
  #next = 1;
  add(run: string, anchor: number, ms: number, agent: string, task: string, kind: TraceKind, text: string) {
    if (!text.trim()) return;
    if (!this.#runs.has(run)) {
      if (this.#runs.size >= 4) this.#runs.delete(this.#runs.keys().next().value!);
      this.#runs.set(run, []);
    }
    const feed = this.#runs.get(run)!;
    // Cut on code point boundaries; strip control characters, not content.
    const cleaned = text.replace(/[\u0000-\u001f\u007f]/g, ' ');
    feed.push({id: this.#next++, anchor, ms, agent, task, kind, text: Array.from(cleaned).slice(0, 500).join('')});
    if (feed.length > 240) feed.shift();
  }
  read(run: string, after: number) {
    return this.#runs.get(run)?.filter(row => row.id > after) ?? [];
  }
  delete(run: string) {
    this.#runs.delete(run);
  }
  clear() {
    this.#runs.clear();
  }
}
