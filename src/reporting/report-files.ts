import {mkdirSync, writeFileSync} from 'node:fs';
import type {ReportSnapshot} from '../contracts/index.ts';
import {markdown} from './report-export.ts';

export {reportAtSequence} from '../persistence/report-checkpoint.ts';
export {exportSnapshot} from './report-snapshot.ts';

export async function writeReport(
  folder: string,
  {report, files, activity}: ReportSnapshot,
  {pdf = false, relative = false}: {pdf?: boolean; relative?: boolean} = {}
) {
  mkdirSync(folder, {recursive: true});
  if (relative && files['mobile-before.png']) writeFileSync(folder + '/mobile-before.png', files['mobile-before.png']);
  writeFileSync(folder + '/report.md', markdown(report, files, {relative, activity}));
  if (pdf) {
    const {reportPdf} = await import('./report-pdf.ts');
    writeFileSync(folder + '/report.pdf', await reportPdf(report, files, activity));
  }
}
