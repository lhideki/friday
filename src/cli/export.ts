import {exportSnapshot, writeReport} from '../reporting/report-files.ts';
import {findHistory} from './history.ts';

const [id, seq, ...extra] = process.argv.slice(2);
const at = seq === undefined ? Number.MAX_SAFE_INTEGER : Number(seq);
if (!/^[0-9a-f-]{36}$/.test(id) || !Number.isSafeInteger(at) || at < 1 || extra.length)
  throw Error('実行 ID と必要に応じてイベント番号を指定してください。');
const snapshot = findHistory(db => exportSnapshot(db, id, at));
if (!snapshot) throw Error('該当する報告がありません。実行 ID とイベント番号をご確認ください。');
const folder = 'output/' + id + '/E' + snapshot.report.seq;
await writeReport(folder, snapshot, {pdf: true});
console.log(folder + '/report.md', folder + '/report.pdf');
