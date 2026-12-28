import type {Answer, Report} from '../contracts/index.ts';

export type ReportPart = 'result' | 'comparison' | 'checks' | 'quality' | 'research' | 'notes' | 'opinions' | 'audit';
type Presentation = {
  kind: 'visual' | 'data' | 'research' | 'document' | 'artifact' | 'status';
  parts: ReportPart[];
};

// Select from the verified checkpoint and its structured deliverable, not
// from individual mission keywords or new model calls. Older checkpoints
// can use the same rules without mutating the audit record.
export function reportLayout(report: Report): Presentation {
  const {brief, manager} = report;
  if (report.status !== 'completed' || report.doubts.length)
    return {
      kind: 'status',
      parts: ['notes', 'checks', 'result', 'quality', 'comparison', 'research', 'opinions', 'audit']
    };
  if (brief?.answer && (brief.kind === 'analysis' || report.objective || brief.file === 'result.csv'))
    return {
      kind: 'data',
      parts: ['result', 'checks', 'quality', 'research', 'notes', 'comparison', 'opinions', 'audit']
    };
  if (brief?.preview)
    return {
      kind: 'visual',
      parts: ['result', 'comparison', 'checks', 'quality', 'research', 'notes', 'opinions', 'audit']
    };
  if (brief?.kind === 'research' || (!brief?.answer && !brief?.file && manager.researchFiles?.length))
    return {
      kind: 'research',
      parts: ['result', 'research', 'checks', 'quality', 'notes', 'comparison', 'opinions', 'audit']
    };
  return {
    kind: brief?.answer ? 'document' : 'artifact',
    parts: ['result', 'checks', 'research', 'quality', 'notes', 'comparison', 'opinions', 'audit']
  };
}

export type AnswerPart = 'prose' | 'preview' | 'table' | 'comparison';

// A chart is appropriate only when the finalized result supplies comparable
// numeric measurements. A conversion keeps the original values as a table.
// All available content is preserved, and unsupported charts aren't invented.
export function answerLayout(answer: Answer): AnswerPart[] {
  const parts: AnswerPart[] = [];
  const prose = !answer.tableBody && answer.sections.length > 0;
  const preview = !!answer.preview;
  const table = !!answer.table;
  const chart = answer.comparison;
  const comparison = !!(
    !answer.convert &&
    chart &&
    chart.items.length > 0 &&
    chart.items.every(item => Number.isFinite(item.value) && item.value >= 0) &&
    (chart.scale === undefined ||
      (Number.isFinite(chart.scale) && chart.scale > 0 && chart.items.every(item => item.value <= chart.scale!)))
  );
  if (comparison) parts.push('comparison');
  if (answer.convert && preview) parts.push('preview');
  if (table) parts.push('table');
  if (!answer.convert && preview) parts.push('preview');
  if (prose) parts.push('prose');
  return parts;
}

// A generated document belongs only to the accepted revision/iteration.
// Progress, failed and historical checkpoints keep the deterministic view.
export function authoredDocument(report: Report) {
  if (report.status !== 'completed' || report.doubts.length) return;
  return report.opinions?.find(
    o => o.role === 'Reporter' && !o.skipped && o.rev === report.rev && o.iteration === report.iteration
  )?.document;
}
