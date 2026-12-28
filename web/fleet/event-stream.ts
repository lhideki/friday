import type {LiveTrace, RunEvent} from '../../src/contracts/index.ts';
import {roleLabel} from '../../src/shared/roles.ts';
import {$, make} from '../dom.ts';
import {activity, eventLabel, statusLabels, usd} from './observatory.ts';
import type {Frame, Seek, Selection} from './types.ts';

// Only supplement the recorded event with information already in its payload.
function recordedSummary(e: RunEvent, detail: string) {
  const lines: string[] = [];
  const add = (label: string, value?: string) => {
    const text = value?.replace(/\s+/g, ' ').trim();
    if (text && !detail.replace(/\s+/g, ' ').includes(text)) lines.push(label + '：' + text);
  };
  if (e.type === 'start' || e.type === 'effort_change' || e.type === 'model_change')
    add('配分理由（ルール）', e.effortReason);
  add('判定概要（記録）', e.assessment?.text);
  const confidence = e.assessment?.confidence;
  if (
    e.assessment?.status === 'ok' &&
    confidence != null &&
    Number.isFinite(confidence) &&
    confidence >= 0 &&
    confidence <= 1
  )
    add('判定の確信度（記録）', Math.round(confidence * 100) + '%');
  add('審査理由（記録）', e.review?.reason ?? e.review?.brief);
  add('所見（記録）', e.opinion?.note ?? e.support?.note);
  return lines.join('　·　');
}

function rowFor(e: RunEvent, frame: Frame, seek: Seek) {
  const {id, action} = activity(e);
  const row = make('button', '', 'event');
  row.id = 'row-' + e.seq;
  const n = frame.nodes[id];
  row.dataset.role = n?.role || 'Observer';
  const behavior = n?.instance?.behavior;
  const detail =
    (behavior && !e.text.includes(behavior) ? behavior + ' · ' : '') +
    e.text +
    (e.queue ? ' · 優先度 ' + e.queue.priority : '') +
    (e.sent?.length ? ' · 通知 ' + e.sent.length + ' 件' : '') +
    (e.type === 'start' && e.effort ? ' · effort ' + e.effort : '') +
    (e.files.length ? ' · ' + e.files.join(', ') : '');
  const sources = frame.bySeq
    .get(e.seq)
    ?.filter(x => x.to === id)
    .map(x => frame.nodes[x.from].title);
  const label = e.type !== 'retry' && sources?.length ? 'READ ← ' + sources.join(' + ') : action;
  const actor =
    action === 'HUMAN' ? 'USER' : action === 'ESTIMATE' ? roleLabel('Manager') : n?.title || e.agent || e.type;
  const summary = recordedSummary(e, detail);
  const message = make('span', detail, 'msg');
  if (summary) {
    const note = make('span', summary, 'event-context');
    note.title = summary;
    message.append(note);
  }
  row.title = actor + ' · ' + label + ' · ' + detail + (summary ? '\n' + summary : '');
  row.append(
    make('span', (e.ms / 1000).toFixed(2) + 's · ' + eventLabel(e), 'stamp'),
    make('span', actor, 'actor'),
    make('span', label, 'etype'),
    message,
    make('span', e.cost ? usd(e.cost) : '—', 'money')
  );
  row.onclick = () => seek(e.seq);
  return row;
}

export class EventStream {
  readonly root: HTMLElement;
  readonly seek: Seek;
  readonly log: HTMLElement;
  readonly work: HTMLElement;
  readonly badge: HTMLElement;
  readonly clock: HTMLElement;
  readonly latest: HTMLButtonElement;
  selected: HTMLElement | null = null;
  timer: ReturnType<typeof setInterval> | undefined;
  follow: boolean = false;
  offline: boolean = false;
  count: number = 0;
  traceCursor = 0;
  private traces: LiveTrace[] = [];
  private traceSignature = '';

  receiveTraces(rows: LiveTrace[]) {
    const fresh = rows.filter(row => row.revision > this.traceCursor);
    if (!fresh.length) return;
    this.traceCursor = Math.max(...fresh.map(row => row.revision));
    const byId = new Map(this.traces.map(row => [row.id, row]));
    for (const row of fresh) byId.set(row.id, row);
    this.traces = [...byId.values()].sort((a, b) => a.id - b.id).slice(-240);
  }

  renderTraces(follow: boolean, cursor: number) {
    const visible = follow ? this.traces.filter(row => row.anchor <= cursor) : [];
    const signature = visible.map(row => row.id + ':' + row.revision).join(',');
    if (signature === this.traceSignature) return;
    this.traceSignature = signature;
    const log = this.log,
      top = log.scrollTop,
      height = log.scrollHeight;
    const existing = new Map(
      Array.from(log.querySelectorAll<HTMLElement>('.live-trace')).map(el => [Number(el.dataset.traceId), el])
    );
    const keep = new Set(visible.map(row => row.id));
    for (const [id, el] of existing) if (!keep.has(id)) el.remove();
    for (const trace of visible.toReversed()) {
      const anchor = log.querySelector('#row-' + trace.anchor);
      if (!anchor) continue;
      const prior = existing.get(trace.id);
      if (prior) {
        if (prior.dataset.traceRevision !== String(trace.revision)) {
          prior.dataset.traceRevision = String(trace.revision);
          prior.title = trace.agent + ' · ' + trace.task + ' · ' + trace.text;
          prior.querySelector('.stamp')!.textContent = (trace.ms / 1000).toFixed(2) + 's · LIVE';
          prior.querySelector('.msg')!.textContent = trace.text;
        }
        continue;
      }
      const row = make('div', '', 'live-trace');
      const type = trace.kind === 'summary' ? 'SUMMARY' : trace.kind === 'tool' ? 'TOOL' : 'OUTPUT';
      row.dataset.traceId = String(trace.id);
      row.dataset.traceRevision = String(trace.revision);
      row.dataset.anchor = String(trace.anchor);
      row.title = trace.agent + ' · ' + trace.task + ' · ' + trace.text;
      row.append(
        make('span', (trace.ms / 1000).toFixed(2) + 's · LIVE', 'stamp'),
        make('span', trace.agent + ' · ' + trace.task, 'actor'),
        make('span', type, 'etype'),
        make('span', trace.text, 'msg'),
        make('span', '—', 'money')
      );
      // Older trace rows may already sit before this committed event.
      const before = Array.from(log.querySelectorAll<HTMLElement>('.live-trace')).find(
        el => Number(el.dataset.anchor) === trace.anchor && Number(el.dataset.traceId) < trace.id
      );
      (before ?? anchor).before(row);
    }
    if (top > 1 || (log.contains(document.activeElement) && document.activeElement !== log))
      log.scrollTop = top + log.scrollHeight - height;
    else log.scrollTop = 0;
    this.updateButton();
  }

  constructor(root: HTMLElement, seek: Seek) {
    this.root = root;
    this.seek = seek;
    this.log = $('log');
    this.work = $('streamWork');
    this.badge = $('streamState');
    this.clock = $('streamTime');
    this.latest = $('streamLatest');
    this.log.onscroll = () => this.updateButton();
    this.clear();
  }
  clear() {
    clearInterval(this.timer);
    this.offline = false;
    this.root.hidden = true;
    this.log.replaceChildren();
    this.count = 0;
    this.traceCursor = 0;
    this.traces = [];
    this.traceSignature = '';
    this.selected = null;
  }
  updateButton() {
    this.latest.disabled = this.follow && this.log.scrollTop <= 1;
  }
  disconnected() {
    clearInterval(this.timer);
    this.offline = true;
    this.badge.textContent = '再接続中';
    this.badge.className = 'pill warn';
  }
  render(frame: Frame, seen: RunEvent[], selection: Selection, follow: boolean, total: number) {
    const {current, status, nodes} = frame;
    this.offline = false;
    this.root.hidden = false;
    this.follow = follow;
    const live = follow && (status === 'running' || status === 'pausing');
    this.badge.textContent = follow ? statusLabels[status] : '再生位置';
    this.badge.className =
      'pill' + (live ? ' live' : follow && ['blocked', 'limit', 'failed'].includes(status) ? ' warn' : '');
    const tasks = Object.values(nodes).flatMap(n =>
      n.task && n.phase === 'running' ? [n.task.id + ' ' + n.task.name] : []
    );
    const work = tasks.length
      ? (tasks.length > 1 ? tasks.length + ' 件を並列処理　' : '') + tasks.join('　/　')
      : (current?.text ?? '再生位置は先頭です。');
    if (this.work.textContent !== work) this.work.textContent = this.work.title = work;
    clearInterval(this.timer);
    const tick = () => {
      const ms = (current?.ms ?? 0) + (live && current ? Math.max(0, Date.now() - current.time) : 0);
      this.clock.textContent = (ms / 1000).toFixed(1) + ' s';
    };
    tick();
    if (live) this.timer = setInterval(tick, 250);
    this.latest.textContent = total > seen.length ? '↑ 最新 +' + (total - seen.length) : '↑ 最新へ';

    // Keep older rows and keyboard focus intact while new events arrive.
    const log = this.log;
    if (!follow || this.count > seen.length) this.renderTraces(false, seen.length);
    const oldTop = log.scrollTop,
      oldHeight = log.scrollHeight,
      changed = this.count !== seen.length;
    if (!this.count) log.replaceChildren();
    while (this.count > seen.length) {
      log.firstElementChild?.remove();
      this.count--;
    }
    if (!seen.length) log.append(make('div', work, 'empty'));
    if (seen.length > this.count) {
      const rows = seen
        .slice(this.count)
        .reverse()
        .map(e => rowFor(e, frame, this.seek));
      log.prepend(...rows);
    }
    this.count = seen.length;
    const selected = frame.pipes.find(p => p.id === selection.pipe)?.transfers.at(-1)?.e.seq ?? selection.event?.seq;
    const chosen = selected ? log.querySelector<HTMLElement>('#row-' + selected) : null;
    if (chosen !== this.selected) {
      this.selected?.classList.remove('selected');
      chosen?.classList.add('selected');
      this.selected = chosen;
      if (chosen) log.scrollTop = chosen.offsetTop;
    } else if (
      changed &&
      follow &&
      (oldTop > 1 || (log.contains(document.activeElement) && document.activeElement !== log))
    ) {
      log.scrollTop = oldTop + log.scrollHeight - oldHeight;
    } else if (changed) log.scrollTop = 0;
    this.updateButton();
    this.renderTraces(follow, seen.length);
  }
}
