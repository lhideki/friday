import type {Plan, Registry, Report, ReportActivity, RunEvent, Task} from '../contracts/index.ts';
import {authoredDocument} from './report-layout.ts';
import {byInstance, eventTask, memberLabel, primaryRole} from './roles.ts';

export const hasActivity = (report: Report) =>
  ['completed', 'cancelled', 'failed', 'blocked', 'limit', 'paused'].includes(report.status);

interface Work {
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
  reused?: number;
  input?: number;
}

// Only use structured facts. Even a task name, check name, perspective,
// model note or file name can contain private or untrusted input.
function result(work: Work, report: Report, registry: Registry) {
  const {task, event: e} = work;
  const current = e.rev === report.rev && !work.discarded && !work.simulated && !work.replaced;
  const published =
    current &&
    (report.retained
      ? e.iteration === report.retained.iteration
      : report.status === 'completed' && !report.doubts.length && e.iteration === report.iteration);
  if (e.type === 'final_review' && e.reading) {
    const target = e.reading.target === 'answer' ? '回答' : '報告書';
    const verdict =
      e.reading.verdict === 'clear' ? '指摘なし' : e.reading.verdict === 'revise' ? '修正依頼' : '判定不能';
    return target + (work.self ? 'を自己査読' : 'を査読') + ' (' + verdict + ')';
  }
  if (e.type === 'role_opinion') {
    if (e.role === 'Router') return 'モデルの配分を判定';
    if (e.role === 'Verifier') return '検査結果に所見を提示';
    if (e.role === 'Observer') return '改善方針に所見を提示';
    if (e.role === 'Reporter' && e.opinion?.document)
      return published && JSON.stringify(e.opinion.document) === JSON.stringify(authoredDocument(report))
        ? '報告書を執筆 (最終版に採用)'
        : '報告書案を作成';
    return '所見を提示';
  }
  if (e.type === 'report_retry') return '報告書案の差し戻し';
  if (e.type === 'report_candidate') return '報告書案を作成 (未確定)';
  if (e.type === 'tool_declined' || e.type === 'tool_requested') return 'ツール申請を審査';
  if (e.type !== 'finish' || !task) {
    if (e.type === 'role_skipped') return 'モデル応答を採用せず';
    const state =
      e.type === 'invalid' || e.type === 'error'
        ? '処理に失敗'
        : e.type === 'blocked' || report.status === 'blocked'
          ? '処理を保留'
          : report.status === 'paused'
            ? '作業を一時停止'
            : '処理を中断';
    if (work.pending) return state + (report.observer.reserved ? ' (未精算)' : ' (精算未確認)');
    return state + (work.metered ? ' (精算済み)' : '');
  }
  const capability = Object.hasOwn(registry.concepts, task.cap) ? registry.concepts[task.cap].name : '作業';
  if (work.simulated) return capability + 'を模擬';
  if (task.parallelFor) return '別案を試行';
  if (task.join?.toolRequest) {
    if (e.receipt?.passed && e.receipt.reused) return '保存済みツールを再検査 (合格・再利用)';
    if (e.receipt) return e.receipt.passed ? 'ツールの検査に合格' : 'ツールの検査で未達';
    return e.support ? 'ツール案を不採用' : 'ツール案を検査に提出';
  }
  if (e.research) return e.research.simulated ? '調査を模擬' : '調査し、出典を' + e.research.citations + '件記録';
  const checks = e.reports ?? e.support?.checks;
  if (checks?.length)
    return (
      (e.reports ? '成果物を検査 (' : '利用者視点の所見 (検査') +
      checks.filter(c => c.ok).length +
      '/' +
      checks.length +
      '件合格)'
    );
  const adoption = report.retained ? ' (直前の合格版)' : ' (最終版に採用)';
  if (e.files?.includes('answer.json'))
    return '回答を編集' + (published && (report.brief?.answer || report.retained?.format === 'text') ? adoption : '');
  if (e.files?.includes('artifact.txt'))
    return 'ファイルを作成' + (published && (report.brief?.file || report.retained?.format === 'file') ? adoption : '');
  if (e.files?.includes('draft.json')) return '原稿を作成';
  if (e.files?.includes('findings.json')) return '論点を整理';
  if (e.files?.includes('advice.json')) return '作業方針を助言';
  if (e.files?.includes('review.json')) return '技術面の所見を提示';
  if (e.files?.includes('frequency.csv')) return '語の頻度を集計';
  if (e.files?.includes('counts.csv')) return '文章を計測';
  if (e.files?.includes('README.md')) return '利用手順を作成';
  return capability;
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
      active.delete(pendingKey);
      continue;
    }
    let item = active.get(key);
    if (e.type === 'start') {
      active.delete(key);
      continue;
    }
    if (!item) {
      if (!['model_call', 'finish', 'role_opinion', 'final_review', 'error'].includes(e.type)) continue;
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
        self: plan.config.finalReview === 'self',
        simulated: !plan.local && (!plan.catalog.live || !!plan.delivery?.simulation || !!plan.delivery?.previewOnly)
      };
      work.push(item);
      active.set(key, item);
    }
    if (e.type === 'decision_skipped') item.pending = false;
    if (e.type === 'model_call') item.pending = true;
    if (e.type === 'usage') {
      item.pending = false;
      item.metered = true;
      // Neither a subscription nor a sent notice establishes a handoff.
      if (!rolled && e.purpose === 'generation')
        for (const link of e.received ?? []) {
          const producer = outputs.get(e.rev + '/' + link.task);
          if (link.event_id && producer?.eventId === link.event_id && producer.job.member !== member)
            producer.job.input = e.seq;
        }
    }
    if (e.type === 'finish' && !rolled) {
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

export function agentActivity(report: Report, events: RunEvent[], registry: Registry): ReportActivity | undefined {
  if (!hasActivity(report)) return;
  const seen = events.filter(e => e.run_id === report.id && e.seq <= report.seq);
  const work = activityAt(report, seen, registry);
  if (!work.length) return;
  const rows: ReportActivity['rows'] = [];
  const members = [...Map.groupBy(work, w => w.member).values()];
  // A new assignee can carry the same role and ordinal as a prior one.
  // Do not expose opaque executor IDs or a free-text behavior to tell them apart.
  const names = Map.groupBy(members, jobs => jobs[0].name);
  for (const jobs of members) {
    const label = jobs[0].name;
    const group = names.get(label)!;
    const name = group.length > 1 ? label + ' · ' + (group.indexOf(jobs) + 1) + '/' + group.length : label;
    const facts = new Map<string, number>();
    const sources = new Set<number>();
    for (const job of jobs) {
      const e = job.event;
      let fact = result(job, report, registry);
      if (job.discarded)
        fact += report.retained && e.iteration > report.retained.iteration ? ' (追加改善を中断)' : ' (改善を不採用)';
      else if (job.reused) fact += ' (旧版から再利用)';
      else if (e.rev !== report.rev) fact += ' (旧版)';
      else if (job.replaced) fact += ' (前の試行)';
      else if (job.input) fact += e.receipt ? ' (判定を後続に入力)' : ' (後続に入力)';
      const count = facts.get(fact) ?? 0;
      facts.delete(fact);
      facts.set(fact, count + 1);
      sources.add(e.seq);
      if (job.reused) sources.add(job.reused);
      if (job.input) sources.add(job.input);
    }
    const parts = [...facts].map(([text, n]) => text + (n > 1 ? ' ×' + n : ''));
    let summary = parts.join('、');
    if (summary.length > 72 && parts.length > 2)
      summary = '全' + jobs.length + '件、直近の活動　' + parts.slice(-2).join('、');
    const refs = [...sources].sort((a, b) => a - b);
    rows.push({name, summary, sources: refs.length > 2 ? [refs[0], refs[refs.length - 1]] : refs});
  }
  return {title: '担当別の活動' + (work.some(w => w.simulated) ? ' (模擬)' : ''), rows};
}
