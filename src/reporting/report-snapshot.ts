import type {DatabaseSync} from 'node:sqlite';
import type {Artifacts, Report, ReportSnapshot, Run} from '../contracts/index.ts';
import {journalEvents} from '../agents/agent-journal.ts';
import {taxonomy} from '../fleet/taxonomy.ts';
import {agentActivity, hasActivity} from './report-activity.ts';
import {reportAtSequence} from '../persistence/report-checkpoint.ts';
import {artifactBody, readJson} from '../persistence/sqlite.ts';
import {replayMetrics} from '../shared/metrics.ts';
import {userBrief} from './report-content.ts';

// Only completed, verified results are public. A retained baseline on a
// terminal checkpoint has already passed the separate proof in reportAtSequence.
function reportEvidence(db: DatabaseSync, id: string, report: Report) {
  const files: Artifacts = {};
  const completed = report.status === 'completed' && !report.doubts.length;
  if (!completed && !report.retained) return {files};

  const select = db.prepare('SELECT body FROM artifacts WHERE run=? AND rev=? AND iteration=? AND name=?');
  const load = (name: string, iteration: number, output = name) => {
    const row = select.get(id, report.rev, iteration, name);
    if (row) files[output] = artifactBody(row.body);
    return !!row;
  };
  if (report.retained)
    load(report.retained.format === 'text' ? 'answer.json' : 'preview.png', report.retained.iteration);
  if (!completed) return {files};

  // Images and answers belong to the exact iteration. An earlier image
  // is only for the approved comparison and cannot replace the current one.
  const image = load('preview.png', report.iteration);
  if (image && report.brief?.mobile) {
    const mobile = load('mobile.png', report.iteration);
    const prior = report.brief.comparison?.iteration;
    if (mobile && prior !== undefined && Number.isInteger(prior) && prior > 0 && prior < report.iteration)
      load('mobile.png', prior, 'mobile-before.png');
  }
  if (report.brief?.answer) load('answer.json', report.iteration);
  // A later iteration can reuse a cited source from the same revision.
  for (const {name} of report.manager.researchFiles ?? []) {
    if (!/^research-[1-3]\.json$/.test(name)) continue;
    const row = db
      .prepare(
        'SELECT body FROM artifacts WHERE run=? AND rev=? AND iteration<=? AND name=? ORDER BY iteration DESC LIMIT 1'
      )
      .get(id, report.rev, report.iteration, name);
    if (row) files[name] = artifactBody(row.body);
  }
  const preview = image ? {rev: report.rev, iteration: report.iteration, mobile: !!files['mobile.png']} : undefined;
  return {files, preview};
}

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
  const {files, preview} = reportEvidence(db, id, report);
  // Only the matching final state may supply a brief for a legacy report.
  if (!report.brief && report.status === 'completed' && !report.doubts.length) {
    const row = db.prepare('SELECT state FROM runs WHERE id=?').get(id);
    const s = row && readJson<Run>(row.state);
    if (s?.seq === report.seq && s.status === 'completed' && s.reportSources?.repairs)
      report.brief = userBrief(s, report.manager, report.observer, [], preview);
  }
  return {report, files, ...(appendix ? {activity: agentActivity(report, entries, taxonomy, db)} : {})};
}
