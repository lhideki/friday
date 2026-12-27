import type {DatabaseSync} from 'node:sqlite';
import type {Plan, RunEvent} from '../contracts/index.ts';
import {readJson} from '../persistence/sqlite.ts';
import type {Trace} from '../shared/coordination.ts';
import {concurrentGroups, coordination} from '../shared/coordination.ts';
import {findHistory} from './history.ts';

// Read only this run. Never open the provider, materialize attachments,
// or include model prompts and artifact contents in the exported trace.
export function fleetCheck(db: DatabaseSync, id: string) {
  const row = db.prepare("SELECT json_extract(state,'$.plan') AS plan FROM runs WHERE id=?").get(id);
  if (!row) return;
  const events = db
    .prepare(
      `SELECT json_remove(data,'$.report','$.definition') AS data FROM events WHERE run=? AND
    (json_extract(data,'$.type') IN ('start','finish','model_call','usage','quality_result','coordination')
     OR json_type(data,'$.sent')='array' OR json_type(data,'$.discardAfter') IS NOT NULL) ORDER BY seq`
    )
    .all(id)
    .map(e => readJson<RunEvent>(e.data));
  return coordination(readJson<Plan>(row.plan), events);
}

function describeTrace(trace: Trace) {
  const lines = ['構成　' + trace.strategy + ' / ' + trace.mode];
  if (trace.dispatches.length)
    lines.push(
      '優先キューの開始順　' +
        trace.dispatches
          .map(d => d.task + '(優先度 ' + d.priority + (d.wait ? '・待機 ' + d.wait + ' 回' : '') + ')')
          .join(' → ')
    );
  if (trace.messages.length)
    lines.push(
      '通知　' + trace.messages.length + ' 件、受信確認 ' + trace.messages.filter(m => m.recipient).length + ' 件'
    );
  for (const exchange of trace.exchanges)
    lines.push(
      'E' + exchange.seq + '　' + exchange.text,
      ...exchange.branches.map(row => '  ' + row.group + '　' + row.tasks.join(' + ') + ' → ' + exchange.task)
    );
  if (trace.batches.length) {
    lines.push(
      '生成APIの呼び出しから精算までを計測しました。最大 ' +
        trace.peak +
        ' 個体、2個体以上の重複は合計 ' +
        trace.parallelMs +
        ' ms です。'
    );
    for (const b of concurrentGroups(trace.batches))
      lines.push(
        b.batches.map(n => 'E' + n).join(' + ') +
          '　' +
          b.calls.map(c => c.instance + ' (' + c.task + ')').join('・') +
          '　最大 ' +
          b.peak +
          ' 個体' +
          (b.peak > 1 ? 'が ' + b.peakMs + ' ms 重複しました。' : 'です。')
      );
  } else lines.push('計測できる生成APIの呼び出し記録はありません。');
  for (const b of concurrentGroups(trace.workers))
    lines.push(
      b.batches.map(n => 'E' + n).join(' + ') +
        '　ローカル計算　' +
        b.calls.map(c => c.instance + ' (' + c.task + ')').join('・') +
        '　起動から応答までの重複 ' +
        b.parallelMs +
        ' ms'
    );
  const path = (e: Trace['links'][number]) =>
    'E' + e.source + ' ' + e.from + ' (' + e.task + ') → E' + e.recipient + ' ' + e.to + ' (' + e.target + ')';
  lines.push('完了した成果物の参照　' + trace.links.length + ' 件', ...trace.links.map(path));
  if (trace.receipts.length) lines.push('生成モデルに渡した情報', ...trace.receipts.map(e => path(e) + '　' + e.kind));
  else lines.push('モデルへの入力に含めた情報の記録はありません。');
  for (const issue of trace.issues) lines.push((issue.seq ? 'E' + issue.seq + '　' : '') + issue.reason);
  return lines.join('\n');
}

if (import.meta.main) {
  const args = process.argv.slice(2),
    [id, ...extra] = args.filter(s => s !== '--json');
  if (!/^[0-9a-f-]{36}$/.test(id) || extra.length) throw Error('対象の実行 ID を指定してください。');
  const trace = findHistory(db => fleetCheck(db, id));
  if (!trace) throw Error('該当する履歴がありません。');
  console.log(args.includes('--json') ? JSON.stringify(trace, null, 2) : describeTrace(trace));
  if (trace.issues.length) process.exitCode = 1;
}
