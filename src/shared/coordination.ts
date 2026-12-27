import type {Plan, QueueEntry, RunEvent} from '../contracts/index.ts';

interface Interval {
  task: string;
  instance: string;
  seq?: number;
  settled: number;
  api?: string;
  thread?: number;
  start: number;
  end: number;
}
interface Batch {
  rev: number;
  iteration: number;
  batch: number;
  calls: Interval[];
}
export type MeasuredBatch = Batch & ReturnType<typeof measure>;
interface Link {
  rev: number;
  source: number;
  from: string;
  task: string;
  recipient: number;
  to: string;
  target: string;
}
interface Message extends Omit<Link, 'recipient'> {
  iteration: number;
  sent: number;
  recipient?: number;
  kind: string;
  priority: number;
  optional: boolean;
}
type Dispatch = QueueEntry & {priority: number; seq: number; instance: string};
interface Issue {
  seq?: number;
  task?: string;
  reason: string;
}
type Ref = {task: string; event_id?: string; message?: string; agent?: string};
type Keyed = RunEvent & {task: string};
export type Trace = ReturnType<typeof coordination>;

// Replay only the supplied checkpoint. Never count an allocation, a mock
// event or a Decision + Generation inside one instance as parallel inference.
const instance = (e: RunEvent) => e.instance ?? e.agent ?? '';
const callId = (e: RunEvent) => [e.rev, e.iteration, e.batch, e.task, instance(e), e.api, e.model].join('/');
const groupId = (e: RunEvent) => [e.rev, e.iteration, e.batch].join('/');

function measure(calls: Interval[]) {
  const points = [...new Set(calls.flatMap(c => [c.start, c.end]))].sort((a, b) => a - b);
  let peak = 0,
    peakMs = 0,
    parallelMs = 0;
  for (let i = 1; i < points.length; i++) {
    const start = points[i - 1],
      end = points[i];
    const active = calls.filter(c => c.start <= start && c.end >= end);
    const concurrent = new Set(active.map(c => c.instance)).size;
    if (concurrent > peak) {
      peak = concurrent;
      peakMs = 0;
    }
    if (concurrent === peak) peakMs += end - start;
    if (concurrent > 1) parallelMs += end - start;
  }
  return {peak, peakMs, parallelMs};
}

// A dependent task can start while another branch is still active. Combine
// overlapping dispatches before measuring time so no interval is counted twice.
export function concurrentGroups(groups: MeasuredBatch[]) {
  const result: (MeasuredBatch & {batches: number[]})[] = [];
  let end = -Infinity;
  for (const g of groups.toSorted((a, b) => a.batch - b.batch)) {
    const last = result.at(-1);
    const start = Math.min(...g.calls.map(c => c.start));
    if (last && last.rev === g.rev && last.iteration === g.iteration && start < end) {
      last.calls.push(...g.calls);
      last.batches.push(g.batch);
    } else {
      result.push({...g, calls: [...g.calls], batches: [g.batch]});
      end = -Infinity;
    }
    end = Math.max(end, ...g.calls.map(c => c.end));
  }
  for (const group of result) if (group.batches.length > 1) Object.assign(group, measure(group.calls));
  return result;
}

export function coordination(plan: Plan, events: RunEvent[]) {
  const mode =
    plan.formation?.stage === 'design' ? 'design' : plan.local ? 'local' : plan.catalog?.live ? 'live' : 'mock';
  const pending: Map<string, RunEvent> = new Map(),
    done: Map<string, RunEvent> = new Map(),
    groups: Map<string, Batch> = new Map(),
    threads: Map<string, Batch> = new Map(),
    links: Link[] = [],
    receipts: (Link & {kind: string})[] = [],
    issues: Issue[] = [];
  const mail: Map<string, Message> = new Map(),
    dispatches: Dispatch[] = [];
  const problem = (e: RunEvent, reason: string) => issues.push({seq: e.seq, task: e.task, reason});
  function link(e: Keyed, ref: Ref, channel?: string) {
    const source = done.get(ref.task);
    if (
      !source ||
      source.event_id !== ref.event_id ||
      source.seq >= e.seq ||
      source.rev !== e.rev ||
      source.run_id !== e.run_id ||
      (ref.agent && ref.agent !== source.agent)
    ) {
      problem(e, '引き渡し元の完了記録が一致しません。');
      return;
    }
    const entry = {
      rev: e.rev,
      source: source.seq,
      from: instance(source),
      task: ref.task,
      recipient: e.seq,
      to: instance(e),
      target: e.task
    };
    if (ref.message || (e.queue && !channel)) {
      const m = ref.message ? mail.get(ref.message) : undefined;
      if (
        !m ||
        m.recipient ||
        m.sent >= e.seq ||
        m.source !== entry.source ||
        m.rev !== e.rev ||
        m.iteration !== e.iteration ||
        m.from !== entry.from ||
        m.task !== ref.task ||
        m.to !== entry.to ||
        m.target !== e.task ||
        (m.optional ? m.kind !== channel : !!channel)
      ) {
        problem(e, '通知の送信先、版、または受信履歴が一致しません。');
        return;
      }
      m.recipient = e.seq;
    }
    if (channel) receipts.push({...entry, kind: channel});
    else links.push(entry);
  }
  const history: {task: string; seq: number; previous?: RunEvent}[] = [],
    exchanges: ({seq: number; task: string; text: string} & Pick<
      NonNullable<RunEvent['exchange']>,
      'branches' | 'messages'
    >)[] = [];
  for (const event of events) {
    const e = event as Keyed;
    if (e.discardAfter) {
      // Revert only the inputs. Calls and charges still happened.
      while (history.length && history.at(-1)!.seq > e.discardAfter) {
        const {task, previous} = history.pop()!;
        if (previous) done.set(task, previous);
        else done.delete(task);
      }
    }
    if (!e.task && (e.type === 'start' || e.type === 'finish' || e.exchange || e.purpose === 'generation')) {
      problem(e, '作業の識別子がありません。');
      continue;
    }
    if (e.type === 'start' || e.type === 'finish') history.push({task: e.task, seq: e.seq, previous: done.get(e.task)});
    if (e.type === 'coordination' && e.exchange) {
      const {receipts: inputs, messages, branches} = e.exchange;
      const sources = new Map(inputs.map(row => [row.task, row.source]));
      if (
        sources.size !== inputs.length ||
        inputs.some(row => {
          const source = done.get(row.task);
          return (
            !source ||
            source.run_id !== e.run_id ||
            source.rev !== e.rev ||
            source.event_id !== row.source ||
            instance(source) !== row.owner ||
            source.seq >= e.seq
          );
        }) ||
        messages.some(m => sources.get(m.from) !== m.source || (m.to !== e.task && !sources.has(m.to)))
      )
        problem(e, '合流時の担当と成果の記録が一致しません。');
      exchanges.push({seq: e.seq, task: e.task, text: e.text, branches, messages});
    }
    if (e.type === 'finish') {
      done.set(e.task, e);
      if (e.worker) {
        const group: Batch = threads.get(groupId(e)) ?? {
          rev: e.rev,
          iteration: e.iteration,
          batch: e.batch ?? e.seq,
          calls: []
        };
        group.calls.push({task: e.task, instance: instance(e), settled: e.seq, ...e.worker});
        threads.set(groupId(e), group);
      }
    }
    if (e.type === 'start') {
      done.delete(e.task);
      if (e.queue) {
        const {task, kind, priority, wait, order} = e.queue;
        const policy = plan.formation?.dispatch;
        if (
          task !== e.task ||
          !Number.isInteger(priority) ||
          priority < 0 ||
          priority > 99 ||
          !Number.isSafeInteger(wait) ||
          wait < 0 ||
          !Number.isSafeInteger(order) ||
          order < 1 ||
          (policy &&
            (!Object.hasOwn(policy.priority, kind) ||
              priority !== Math.min(99, policy.priority[kind] + policy.aging * wait)))
        )
          problem(e, '優先キューの記録が不正です。');
        else dispatches.push({seq: e.seq, task, instance: instance(e), kind, priority, wait, order});
      }
      for (const ref of e.inputs ?? []) link(e, ref);
      if (e.inputs && e.dependencies?.some(d => !e.inputs?.some(i => i.task === d)))
        problem(e, '前提作業の完了記録が不足しています。');
    }
    for (const m of e.sent ?? []) {
      const source = done.get(m.task);
      if (
        !source ||
        source.event_id !== m.event_id ||
        source.run_id !== e.run_id ||
        source.rev !== e.rev ||
        instance(source) !== m.from ||
        !m.id ||
        mail.has(m.id)
      ) {
        problem(e, '通知の送信元または識別子を確認できません。');
        continue;
      }
      mail.set(m.id, {
        sent: e.seq,
        rev: e.rev,
        iteration: e.iteration,
        source: source.seq,
        task: m.task,
        from: m.from,
        target: m.target,
        to: m.to,
        kind: m.kind,
        priority: m.priority,
        optional: !!m.optional
      });
    }
    if (mode !== 'live' || e.purpose !== 'generation') continue;
    if (e.type === 'model_call') {
      pending.set(callId(e), e);
      for (const ref of e.received ?? []) link(e, ref, ref.kind);
    } else if (e.type === 'usage') {
      const call = pending.get(callId(e));
      if (!call) continue; // Legacy usage-only events have no observed start.
      pending.delete(callId(e));
      if (e.time < call.time || e.seq <= call.seq) {
        problem(e, '呼び出し時刻の順序が不正です。');
        continue;
      }
      const group: Batch = groups.get(groupId(e)) ?? {
        rev: e.rev,
        iteration: e.iteration,
        batch: e.batch ?? e.seq,
        calls: []
      };
      group.calls.push({
        task: e.task,
        instance: instance(e),
        api: e.api,
        seq: call.seq,
        settled: e.seq,
        start: call.time,
        end: e.time
      });
      groups.set(groupId(e), group);
    }
  }
  const batches = Array.from(groups.values(), g => ({...g, ...measure(g.calls)}));
  const workers = Array.from(threads.values(), g => ({...g, ...measure(g.calls)}));
  const windows = concurrentGroups(batches);
  const peak = Math.max(0, ...windows.map(b => b.peak));
  const workerPeak = Math.max(0, ...concurrentGroups(workers).map(b => b.peak));
  const parallelMs = windows.reduce((s, b) => s + b.parallelMs, 0);
  if (plan.resolved === 'single' && (peak > 1 || workerPeak > 1))
    issues.push({reason: '単一構成で複数個体の呼び出しが重なりました。'});
  const messages = [...mail.values()];
  return {
    strategy: plan.resolved,
    mode,
    peak,
    parallelMs,
    batches,
    workers,
    workerPeak,
    links,
    receipts,
    exchanges,
    messages,
    dispatches,
    issues
  };
}
