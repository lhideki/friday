import {mkdirSync, writeFileSync} from 'node:fs';
import type {DatabaseSync} from 'node:sqlite';
import type {Artifacts, ReportSnapshot, Run} from '../contracts/index.ts';
import {journalEvents} from '../agents/agent-journal.ts';
import {taxonomy} from '../fleet/taxonomy.ts';
import {agentActivity, hasActivity} from './report-activity.ts';
import {reportAtSequence} from '../persistence/report-checkpoint.ts';
import {artifactBody, readJson} from '../persistence/sqlite.ts';
import {replayMetrics} from '../shared/metrics.ts';
import {userBrief} from './report-content.ts';
import {markdown} from './report-export.ts';
import {reportPdf} from './report-pdf.ts';

export {reportAtSequence};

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
  return {report, files, ...(appendix ? {activity: agentActivity(report, entries, taxonomy, db)} : {})};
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
