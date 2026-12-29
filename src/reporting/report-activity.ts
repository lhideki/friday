import type {DatabaseSync} from 'node:sqlite';
import type {Plan, Registry, Report, ReportActivity, RunEvent, Task} from '../contracts/index.ts';
import {publicEvidence} from './activity-evidence.ts';
import {summarize} from './activity-summary.ts';
import {byInstance, eventTask, memberLabel, primaryRole, roleName} from '../shared/roles.ts';

export const hasActivity = (report: Report) =>
  ['completed', 'cancelled', 'failed', 'blocked', 'limit', 'paused'].includes(report.status);

export interface Work {
  recipient?: string;
  format?: string;
  member: string;
  name: string;
  task?: Task;
  event: RunEvent;
  simulated: boolean;
  self: boolean;
  discarded: boolean;
  replaced?: boolean;
  pending?: boolean;
  metered?: boolean;
  generated?: boolean;
  staged?: boolean;
  inspection?: RunEvent;
  reused?: number;
  input?: number;
}

// A rollback restores an earlier iteration number. Use the actual event
// boundary, not iteration alone, to exclude the rejected version.
function rejected(events: RunEvent[]) {
  const discarded = new Set<number>();
  let end = Infinity;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.seq > end) discarded.add(e.seq);
    if (e.discardAfter !== undefined) end = Math.min(end, e.discardAfter);
  }
  return discarded;
}

function activityAt(report: Report, seen: RunEvent[], registry: Registry) {
  const discarded = rejected(seen);
  const work: Work[] = [];
  const active = new Map<string, Work>();
  const outputs = new Map<string, {eventId: string; job: Work}>();
  let plan: Plan | undefined;
  for (const e of seen) {
    if (e.definition) plan = e.definition;
    if (!plan || !e.task) continue;
    const task = eventTask(plan, e);
    const member =
      e.instance ?? (task ? byInstance(task) : (e.agent ?? (e.type === 'report_retry' ? 'reporter' : undefined)));
    const role = task ? primaryRole(task) : e.role;
    if (!member || !role || !Object.hasOwn(registry.roles, role)) continue;
    const key = JSON.stringify([e.rev, e.iteration, e.task, member]);
    const rolled =
      discarded.has(e.seq) || !!(report.retained && e.rev === report.rev && e.iteration > report.retained.iteration);
    const ref = e.rev + '/' + e.task;
    // Copying a file is not a new execution. Keep the original owner
    // even through multiple revisions and changes of assignee.
    if (e.type === 'finish' && e.reusedFrom !== undefined) {
      const origin = outputs.get(e.reusedFrom + '/' + e.task);
      if (origin && !rolled) {
        origin.job.reused = e.seq;
        outputs.set(ref, {eventId: e.event_id, job: origin.job});
      }
      continue;
    }
    if (e.type === 'report_retry' || e.type === 'tool_requested' || e.type === 'tool_declined') {
      const prior = e.type === 'report_retry' ? 'REPORTER' : 'TOOLREVIEW';
      const pendingKey = JSON.stringify([e.rev, e.iteration, prior, member]);
      const job = active.get(pendingKey);
      if (job) job.event = e;
      else if (e.type === 'tool_requested') {
        // A Manager can order a tool as part of its own design, without a
        // separate model consultation. An order is never a creation receipt.
        const owner = outputs.get(ref)?.job;
        if (owner?.member === member && owner.event.iteration === e.iteration)
          work.push({...owner, event: e, discarded: rolled, input: undefined});
      }
      active.delete(pendingKey);
      continue;
    }
    let item = active.get(key);
    if (e.type === 'start') {
      active.delete(key);
      continue;
    }
    if (!item) {
      if (!['model_call', 'finish', 'role_opinion', 'final_review', 'error', 'tool_staged'].includes(e.type)) continue;
      if (e.type === 'finish' && !task) continue;
      if (e.type === 'role_opinion' && (!e.opinion || e.opinion.skipped)) continue;
      if (e.type === 'final_review' && e.reading?.verdict === 'unavailable') continue;
      if (task?.workflow === 'tool-check' && !e.receipt && e.type === 'finish') continue;
      const assigned = plan.formation?.instances.find(m => m.id === member);
      const local = task && (e.model === 'code' || task.quality === 0);
      const suffix =
        task?.workflow === 'tool-check'
          ? ' (共有ツール)'
          : local
            ? ' (ローカル)'
            : e.task === 'VERIFIER'
              ? ' (モデル)'
              : '';
      item = {
        member,
        name: memberLabel({id: member, role, ordinal: assigned?.ordinal, count: assigned?.count}, false) + suffix,
        task,
        event: e,
        discarded: rolled,
        format: plan.delivery?.file?.match(/\.(html|css|txt|js|json|csv|md|py)$/i)?.[1]?.toUpperCase(),
        self: plan.config.finalReview === 'self',
        simulated: !plan.local && (!plan.catalog.live || !!plan.delivery?.simulation || !!plan.delivery?.previewOnly)
      };
      work.push(item);
      active.set(key, item);
    }
    if (e.type === 'tool_staged') item.staged = true;
    if (e.type === 'decision_skipped') item.pending = false;
    if (e.type === 'model_call') item.pending = true;
    if (e.type === 'usage') {
      item.pending = false;
      item.metered = true;
      if (e.purpose === 'generation') item.generated = true;
      // Neither a subscription nor a sent notice establishes a handoff.
      if (!rolled && e.purpose === 'generation')
        for (const link of e.received ?? []) {
          const producer = outputs.get(e.rev + '/' + link.task);
          if (link.event_id && producer?.eventId === link.event_id && producer.job.member !== member) {
            producer.job.input = e.seq;
            producer.job.recipient = roleName(role);
          }
        }
    }
    if (e.type === 'finish' && !rolled) {
      // Only the independent checker of this exact staged work can
      // establish its outcome. Distribution alone never proves execution.
      if (task?.workflow === 'tool-check' && e.receipt && e.receipt.name === task.join?.toolRequest?.name) {
        const maker = outputs.get(e.rev + '/' + task.deps[0])?.job;
        if (
          maker?.staged &&
          maker.member !== member &&
          maker.task?.workflow === 'maker' &&
          maker.event.rev === e.rev &&
          maker.event.iteration === e.iteration &&
          JSON.stringify(maker.task.join?.toolRequest) === JSON.stringify(task.join.toolRequest)
        )
          maker.inspection = e;
      }
      const prior = outputs.get(ref)?.job;
      if (prior && prior.event.rev === e.rev) prior.replaced = true;
      outputs.set(ref, {eventId: e.event_id, job: item});
    }
    if (['model_call', 'usage', 'report_candidate', 'invalid', 'error', 'blocked'].includes(e.type)) item.event = e;
    if (!['finish', 'final_review', 'role_opinion', 'role_skipped'].includes(e.type)) continue;
    active.delete(key);
    item.event = e;
  }
  return work.filter(w => (w.event.type !== 'model_call' && w.event.type !== 'role_skipped') || w.pending || w.metered);
}

export function agentActivity(
  report: Report,
  events: RunEvent[],
  registry: Registry,
  db?: DatabaseSync
): ReportActivity | undefined {
  if (!hasActivity(report)) return;
  const seen = events.filter(e => e.run_id === report.id && e.seq <= report.seq);
  const work = activityAt(report, seen, registry);
  if (!work.length) return;
  const rows: ReportActivity['rows'] = [];
  const facts = publicEvidence(db, report, seen);
  const members = [...Map.groupBy(work, w => w.member).values()];
  // A new assignee can carry the same role and ordinal as a prior one.
  // Do not expose opaque executor IDs or a free-text behavior to tell them apart.
  const names = Map.groupBy(members, jobs => jobs[0].name);
  for (const jobs of members) {
    const label = jobs[0].name;
    const group = names.get(label)!;
    const name = group.length > 1 ? label + ' · ' + (group.indexOf(jobs) + 1) + '/' + group.length : label;
    rows.push({name, ...summarize(jobs, report, registry, facts)});
  }
  return {title: '担当別の活動' + (work.some(w => w.simulated) ? ' (模擬)' : ''), rows};
}
