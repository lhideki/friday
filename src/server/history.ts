import type {ServerResponse} from 'node:http';
import type {ReportActivity} from '../contracts/index.ts';
import {journalEvents} from '../agents/agent-journal.ts';
import {taxonomy} from '../fleet/taxonomy.ts';
import {ledger} from '../persistence/consultation-ledger.ts';
import {questionView} from '../reporting/question-view.ts';
import {agentActivity, hasActivity} from '../reporting/report-activity.ts';
import {markdown} from '../reporting/report-export.ts';
import {exportSnapshot} from '../reporting/report-snapshot.ts';
import {PdfTimeout, reportPdf} from '../reporting/report-pdf.ts';
import {questionLedgerVersion} from '../shared/question-ledger.ts';
import {resumeReview} from '../runtime/replan.ts';
import type {Runtime} from '../runtime/runtime.ts';
import {replyTo} from './http.ts';

// A dashboard can serve multiple reads during a single PDF export.
export function historyRoutes(runtime: Runtime) {
  let printing = false;
  return async (id: string, operation: string | undefined, url: URL, res: ServerResponse) => {
    const reply = replyTo(res);
    if (operation === 'questions') return reply(200, questionView(runtime.db, id, Number(url.searchParams.get('at'))));
    if (operation === 'report') {
      const at = Number(url.searchParams.get('at') ?? Number.MAX_SAFE_INTEGER);
      if (!Number.isSafeInteger(at) || at < 1) return reply(400, {error: '報告時点が不正です。'});
      const format = url.searchParams.get('format') ?? 'md';
      if (!['md', 'pdf'].includes(format)) return reply(400, {error: '出力形式を確認してください。'});
      const snapshot = exportSnapshot(runtime.db, id, at);
      if (!snapshot) return reply(404, {error: 'この時点の報告はありません。'});
      const {report, files, activity} = snapshot;
      let body;
      if (format === 'pdf') {
        if (printing) return reply(409, {error: '別の PDF を作成中です。しばらくしてから再度お試しください。'});
        const controller = new AbortController();
        const stop = () => controller.abort();
        res.once('close', stop);
        printing = true;
        try {
          body = await reportPdf(report, files, activity, controller.signal);
        } catch (error) {
          if (res.destroyed) return;
          if (error instanceof PdfTimeout) return reply(504, {error: error.message});
          return reply(500, {error: 'PDF を作成できませんでした。Chromium のセットアップをご確認ください。'});
        } finally {
          res.off('close', stop);
          printing = false;
        }
        if (res.destroyed) return;
        if (!runtime.report(id, at)) return reply(404, {error: 'この報告は削除されました。'});
      } else body = markdown(report, files, {activity});
      res.setHeader(
        'Content-Disposition',
        'attachment; filename="friday-' + id + '-E' + report.seq + '.' + format + '"'
      );
      return reply(200, body, format);
    }
    const audit = operation === 'audit';

    if (audit) res.setHeader('Content-Disposition', 'attachment; filename="friday-' + id + '.json"');
    const after = audit ? 0 : Number(url.searchParams.get('after')) || 0;
    const rows =
      !audit && url.searchParams.has('trace')
        ? runtime.traces.read(id, Number(url.searchParams.get('trace')) || 0)
        : [];
    // A cancelled run can still receive meters from requests already sent.
    // This is a transient polling hint, never part of the saved audit.
    const updates = {
      ...(rows.length ? {trace: rows} : {}),
      ...(!audit && runtime.settling(id) ? {settling: true} : {})
    };
    // A long model call may span many polls. No snapshot or report
    // needs to be read or transferred until another event commits.
    const charges = ledger(runtime.db, 'question:' + id);
    // Keep the cheap poll for unchanged events AND consultation accounts.
    // Questions reserve and settle independently of the mission event log.
    if (
      after > 0 &&
      url.searchParams.get('changes') === '1' &&
      questionLedgerVersion(charges) === (url.searchParams.get('questions') ?? '') &&
      runtime.db.prepare('SELECT max(seq) AS seq FROM events WHERE run=?').get(id)?.seq === after
    )
      return reply(200, {unchanged: true, ...updates});
    const result = runtime.read(id, after);
    delete result.state.finalReview?.candidate;
    if (charges.count) result.questionUsage = charges;
    // Show the verified brief for completed runs from before the
    // report UI upgrade. Leave their persisted events and audit intact.
    const saved = result.state.report;
    if (!audit && saved && !saved.brief && saved.status === 'completed') {
      const event = result.events.find(e => e.seq === saved.seq);
      if (event) event.report = result.state.report = exportSnapshot(runtime.db, id, saved.seq)?.report ?? saved;
    }
    if (!audit && saved && result.state.refinement && ['failed', 'limit', 'blocked'].includes(saved.status)) {
      const event = result.events.find(e => e.seq === saved.seq);
      if (event) event.report = result.state.report = runtime.report(id, saved.seq);
    }
    if (!audit) result.resumeReview = resumeReview(runtime, result.state);
    // A presentation-only projection for the visible checkpoints. Never attach
    // artifact excerpts to an event, audit export, stored report or model input.
    const activities: Record<number, ReportActivity> = {};
    if (!audit) {
      const checkpoints = result.events.flatMap(e => (e.report && hasActivity(e.report) ? [e.report] : []));
      const last = checkpoints.at(-1);
      const entries = after && last ? journalEvents(runtime.db, last) : result.events;
      for (const report of checkpoints) {
        const activity = agentActivity(report, entries, taxonomy, runtime.db);
        if (activity) activities[report.seq] = activity;
      }
    }
    return reply(200, {...result, ...updates, ...(Object.keys(activities).length ? {activities} : {})});
  };
}
