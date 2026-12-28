import {mkdirSync, writeFileSync} from 'node:fs';
import type {DatabaseSync} from 'node:sqlite';
import type {Artifacts, Checkpoint, Report, ReportSnapshot, Retained, Run, RunEvent} from '../contracts/index.ts';
import {journalEvents} from '../agents/agent-journal.ts';
import {taxonomy} from '../fleet/taxonomy.ts';
import {agentActivity, hasActivity} from '../shared/report-activity.ts';
import {artifactBody, readJson} from '../persistence/sqlite.ts';
import {replayMetrics} from '../shared/metrics.ts';
import {userBrief} from './report-content.ts';
import {markdown} from './report-export.ts';
import {reportPdf} from './report-pdf.ts';

// A failed optional pass may have an unsettled model call. Surface the
// already verified baseline only at the terminal checkpoint. No replay,
// status change, or release of the reservation is involved.
function retainedVersion(db: DatabaseSync, report: Report, message?: string): Retained | undefined {
  const {id, rev, seq, status} = report;
  const row = db
    .prepare(
      `SELECT json_extract(state,'$.refinement.baseline') AS baseline FROM runs WHERE id=?
    AND json_extract(state,'$.seq')=? AND json_extract(state,'$.rev')=? AND json_extract(state,'$.status')=?`
    )
    .get(id, seq, rev, status);
  if (!row?.baseline) return;
  const baseline = readJson<Checkpoint>(row.baseline);
  const {observation, iteration, results, plan, done} = baseline;
  if (
    plan?.config.finalReview ||
    observation?.decision !== 'enhance' ||
    observation.issues?.length ||
    observation.rev !== rev ||
    observation.iteration !== iteration ||
    !Number.isSafeInteger(iteration) ||
    iteration < 1 ||
    iteration >= report.iteration ||
    !done?.includes('T5')
  )
    return;
  const proof = db
    .prepare(
      `SELECT e.seq,e.data,a.body FROM events e JOIN artifacts a ON a.run=e.run
    AND a.rev=? AND a.iteration=? AND a.name='tests.json'
    WHERE e.run=? AND e.seq<? AND json_extract(e.data,'$.event_id')=?`
    )
    .get(rev, iteration, id, seq, results?.T5 ?? null);
  if (!proof) return;
  const event = readJson<RunEvent>(proof.data);
  const {reports, userChecks = []} = event;
  if (
    event.event_id !== id + '-' + proof.seq ||
    event.rev !== rev ||
    event.iteration !== iteration ||
    event.type !== 'finish' ||
    event.task !== 'T5' ||
    !reports?.length ||
    ![...reports, ...userChecks].every(c => c.ok === true) ||
    JSON.stringify(baseline.reports) !== JSON.stringify(reports) ||
    JSON.stringify(baseline.userChecks ?? []) !== JSON.stringify(userChecks) ||
    JSON.stringify(reports, null, 2) !== proof.body
  )
    return;
  const {format, kind, downloads, file} = plan?.delivery ?? {};
  if (!['text', 'file', 'app'].includes(format)) return;
  // A review can reuse earlier predictions or storage code. Check each
  // file against the task result that the baseline actually accepted.
  const outputs = db
    .prepare(
      `SELECT a.name,a.iteration FROM events e JOIN json_each(e.data,'$.files') f
    JOIN artifacts a ON a.run=e.run AND a.rev=? AND a.iteration=json_extract(e.data,'$.iteration') AND a.name=f.value
    WHERE e.run=? AND e.seq<? AND json_extract(e.data,'$.rev')=a.rev AND a.iteration<=?
    AND json_extract(e.data,'$.event_id') IN (SELECT value FROM json_each(?))`
    )
    .all(rev, id, proof.seq, iteration, JSON.stringify(results));
  const required =
    format === 'file'
      ? ['artifact.txt', 'criteria.json', 'README.md']
      : format === 'app'
        ? ['index.html', 'style.css', 'ui.js', 'store.js', 'README.md']
        : [
            'answer.json',
            'answer.md',
            ...(downloads ?? []).map(d => d.file),
            ...(file ? [file] : []),
            ...(kind === 'analysis' ? ['summary.csv'] : [])
          ];
  if (!required.every(name => outputs.some(o => o.name === name))) return;
  if (format === 'text' && !outputs.some(o => o.name === 'answer.json' && o.iteration === iteration)) return;
  const code = message?.match(/\bHTTP [45]\d{2}\b/)?.[0];
  const objective = reports.find(r => r.objective)?.objective;
  const preview =
    (format === 'file' || format === 'app') &&
    event.files?.includes('preview.png') &&
    !!db
      .prepare("SELECT 1 FROM artifacts WHERE run=? AND rev=? AND iteration=? AND name='preview.png'")
      .get(id, rev, iteration);
  return {
    source: Number(proof.seq),
    iteration,
    ...(preview ? {preview: true} : {}),
    format,
    kind,
    downloads,
    file,
    objective,
    text:
      '追加改善が中断しました' +
      (code ? '(' + code + ')' : '') +
      '。直前の合格版(反復 ' +
      iteration +
      ')を表示します。' +
      '成果物の検査は ' +
      (reports.length + userChecks.length) +
      ' 件に合格しました。' +
      (objective?.achieved === false ? '最終評価は目標未達です。' : '')
  };
}

export function reportAtSequence(db: DatabaseSync, id: string, at = Number.MAX_SAFE_INTEGER): Report | undefined {
  const row = db
    .prepare(
      `SELECT json_extract(data,'$.report') AS report,json_extract(data,'$.text') AS message
    FROM events WHERE run=? AND seq<=? AND json_type(data,'$.report')='object' ORDER BY seq DESC LIMIT 1`
    )
    .get(id, at);
  if (!row) return;
  const report = readJson<Report>(row.report);
  if (['failed', 'limit', 'blocked'].includes(report.status)) {
    const retained = retainedVersion(db, report, String(row.message ?? ''));
    if (retained) {
      report.retained = retained;
      // Older reports said no deliverable could be shown before completion.
      const brief = report.brief;
      if (brief?.notes) brief.notes = brief.notes.filter(note => !note.startsWith('作業中の成果は未確定です。'));
      const pending = brief?.rows.find(row => row[0] === '検査' && row[1] === '未確定');
      if (pending) pending[2] = '中断した反復 ' + report.iteration + ' の検査は完了していません。';
      if (report.observer.reserved)
        report.next = '自動再送は行いません。検査済みの反復 ' + retained.iteration + ' の成果を確認できます。';
    }
  }
  return report;
}

// Load screenshots from their exact iteration. The earlier view is only
// for a labelled comparison approved by the Observer for this revision.
export function exportSnapshot(
  db: DatabaseSync,
  id: string,
  at = Number.MAX_SAFE_INTEGER,
  {activity = true} = {}
): ReportSnapshot | undefined {
  const report = reportAtSequence(db, id, at);
  if (!report) return;
  // Old runs contain charges and checklist events, but no chart data.
  // Project only events visible at this checkpoint. Leave the audit intact.
  const appendix = activity && hasActivity(report);
  const entries = !report.metrics || appendix ? journalEvents(db, report) : [];
  if (!report.metrics) report.metrics = replayMetrics(entries);
  const files: Artifacts = {};
  if (report.retained) {
    const name = report.retained.format === 'text' ? 'answer.json' : 'preview.png';
    const saved = db
      .prepare('SELECT body FROM artifacts WHERE run=? AND rev=? AND iteration=? AND name=?')
      .get(id, report.rev, report.retained.iteration, name);
    if (saved) files[name] = artifactBody(saved.body);
  }
  if (report.status === 'completed' && !report.doubts.length) {
    const select = db.prepare('SELECT body FROM artifacts WHERE run=? AND rev=? AND iteration=? AND name=?');
    const image = select.get(id, report.rev, report.iteration, 'preview.png');
    if (image) files['preview.png'] = artifactBody(image.body);
    if (image && report.brief?.mobile) {
      const mobile = select.get(id, report.rev, report.iteration, 'mobile.png');
      if (mobile) files['mobile.png'] = artifactBody(mobile.body);
      const prior = report.brief.comparison?.iteration;
      if (mobile && prior !== undefined && Number.isInteger(prior) && prior > 0 && prior < report.iteration) {
        const before = select.get(id, report.rev, prior, 'mobile.png');
        if (before) files['mobile-before.png'] = artifactBody(before.body);
      }
    }
    if (report.brief?.answer) {
      const answer = db
        .prepare("SELECT body FROM artifacts WHERE run=? AND rev=? AND iteration=? AND name='answer.json'")
        .get(id, report.rev, report.iteration);
      if (answer) files['answer.json'] = artifactBody(answer.body);
    }
    for (const {name} of report.manager.researchFiles ?? []) {
      if (!/^research-[1-3]\.json$/.test(name)) continue;
      const data = db
        .prepare(
          'SELECT body FROM artifacts WHERE run=? AND rev=? AND iteration<=? AND name=? ORDER BY iteration DESC LIMIT 1'
        )
        .get(id, report.rev, report.iteration, name);
      if (data) files[name] = artifactBody(data.body);
    }
    // Legacy runs had no public brief. Only a matching final state may be
    // used for an upgrade. Earlier checkpoints retain their original scope.
    if (!report.brief) {
      const row = db.prepare('SELECT state FROM runs WHERE id=?').get(id);
      const s = row && readJson<Run>(row.state);
      if (s?.seq === report.seq && s.status === 'completed' && s.reportSources?.repairs)
        report.brief = userBrief(
          s,
          report.manager,
          report.observer,
          [],
          image && {rev: report.rev, iteration: report.iteration, mobile: !!files['mobile.png']}
        );
    }
  }
  return {report, files, ...(appendix ? {activity: agentActivity(report, entries, taxonomy)} : {})};
}

export async function writeReport(
  folder: string,
  {report, files, activity}: ReportSnapshot,
  {pdf = false, relative = false}: {pdf?: boolean; relative?: boolean} = {}
) {
  mkdirSync(folder, {recursive: true});
  if (relative && files['mobile-before.png']) writeFileSync(folder + '/mobile-before.png', files['mobile-before.png']);
  writeFileSync(folder + '/report.md', markdown(report, files, {relative, activity}));
  if (pdf) writeFileSync(folder + '/report.pdf', await reportPdf(report, files, activity));
}
