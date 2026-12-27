import type {Answer, Attachment, Delivery, Files, Table, TablePreview} from '../../contracts/index.ts';
import {csvFor, readTable, tableInputs} from './tabular.ts';

// Only these fixed filenames can be granted to the editor. Code examples
// are inert text. A response can neither supply a path nor run a program.
export function sourceTable(attachments: Attachment[], mission: string) {
  const tables = tableInputs(attachments, mission);
  if (tables.length !== 1) throw Error('形式変換では、変換元の表を1つ指定してください。');
  return readTable(tables[0]);
}

function tableResult(table: Table, file: string) {
  if (file === 'result.csv') return csvFor(table, true);
  // The explicit key order also preserves number-like column names.
  return (
    JSON.stringify(
      table.rows.map(row => Object.fromEntries(table.columns.map((name, i) => [name, row[i]]))),
      table.columns,
      2
    ) + '\n'
  );
}

function tablePreview({columns, rows}: Table): TablePreview {
  return {
    columns,
    rows: rows.slice(0, 10).map(row => row.map(v => (v.length > 96 ? v.slice(0, 95) + '…' : v))),
    count: rows.length
  };
}

export function renderResult(
  delivery: Delivery,
  answer: Answer,
  attachments: Attachment[],
  mission: string
): {body?: string; preview?: TablePreview} {
  const {file, convert} = delivery;
  if (!file) return {};
  if (convert) {
    const table = sourceTable(attachments, mission);
    return {body: tableResult(table, file), preview: tablePreview(table)};
  }
  const content = answer.sections.map(s => s.body).join('\n\n');
  if (!content.trim() || /^\s*\x60{3}/.test(content)) return {};
  if (file === 'result.txt') return {body: content + '\n'};
  if (answer.sections.length !== 1) return {};
  // Malformed drafts remain in the internal JSON. Never publish an
  // unvalidated CSV or use a model's string as a sheet formula.
  try {
    if (file === 'result.json') {
      const value = JSON.parse(content, (_key, v, context) =>
        typeof v === 'number' ? JSON.rawJSON(context.source!) : v
      );
      if (value && typeof value === 'object' && !JSON.isRawJSON(value))
        return {body: JSON.stringify(value, null, 2) + '\n'};
    } else {
      const table = readTable({name: 'result.csv', text: content});
      return {body: tableResult(table, file), preview: tablePreview(table)};
    }
  } catch {}
  return {};
}

export function outputChecks(
  check: (name: string, ok: unknown) => void,
  delivery: Delivery,
  answer: Answer,
  files: Files,
  attachments: Attachment[],
  mission: string
) {
  const {file, count} = delivery;
  if (count)
    check(
      '指定された ' + count + ' 件を1件ずつ別の節に示します',
      answer.sections.length === count && new Set(answer.sections.map(s => s.heading)).size === count
    );
  if (!file) return;
  const {body, preview} = renderResult(delivery, answer, attachments, mission);
  const format = file.split('.')[1].toUpperCase();
  check(format + ' の本文を指定形式で保存できます', body && files[file] === body);
  if (delivery.convert) {
    const {columns, rows} = sourceTable(attachments, mission);
    if (file === 'result.json') {
      const list = JSON.parse(files[file]);
      check(
        '全行の列名と値が元の表に一致します',
        list.length === rows.length &&
          rows.every(
            (row, i) => Object.keys(list[i]).length === columns.length && row.every((v, j) => list[i][columns[j]] === v)
          )
      );
    } else {
      const output = readTable({name: file, text: files[file]});
      check(
        '全行と全列を欠落なく CSV に変換しました',
        output.rows.length === rows.length &&
          output.columns.length === columns.length &&
          csvFor({columns, rows}, true) === files[file]
      );
    }
  }
  if (preview)
    check('表のプレビューと保存内容が一致します', JSON.stringify(preview) === JSON.stringify(answer.preview));
}
