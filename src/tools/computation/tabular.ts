import type {Comparison, SummaryTable, Table, TableSource} from '../../contracts/index.ts';
import {missionParts} from '../../planning/mission.ts';

type Input = {kind: string; name: string; text?: string};

// Only structured, inline data are processed. Quoted separators and embedded
// newlines are significant. Reject ambiguous or ragged tables before billing.
function separated(text: string, separator: string): string[][] {
  const rows = [];
  let row: string[] = [],
    field = '',
    quoted = false,
    closed = false;
  const finish = () => {
    row.push(field);
    field = '';
    closed = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (c === separator) finish();
    else if (c === '\n' || c === '\r') {
      const populated = closed || field || row.length;
      finish();
      if (populated) rows.push(row);
      row = [];
      if (c === '\r' && text[i + 1] === '\n') i++;
    } else if (closed || (c === '"' && field)) throw Error('CSV の引用符と区切りを確認してください。');
    else if (c === '"') quoted = true;
    else field += c;
  }
  if (quoted) throw Error('CSV の引用符が閉じていません。');
  if (row.length || field || closed) {
    finish();
    rows.push(row);
  }
  return rows;
}

export const isTable = (file: Input) => file.kind === 'text' && /\.(csv|tsv|json|jsonl)$/i.test(file.name);

// Pasted tables use the same parser, limits and independent checks as
// uploads. Neither the contents nor a filename can select a program.
export function tableInputs(files: Input[], mission: string): TableSource[] {
  const tables = files.filter((file): file is Input & TableSource => isTable(file) && typeof file.text === 'string');
  if (tables.length) return tables;
  const {source, instruction} = missionParts(mission);
  if (!source) return [];
  const raw = source.replace(/^\x60{3}(?:csv|tsv|jsonl?)?\s*\n([\s\S]*?)\n\x60{3}$/i, '$1');
  const extension = raw.startsWith('[')
    ? 'json'
    : raw.startsWith('{')
      ? 'jsonl'
      : raw.includes('\t')
        ? 'tsv'
        : raw.includes(',') || /\bcsv\b/i.test(instruction)
          ? 'csv'
          : undefined;
  return extension ? [{kind: 'text', name: 'input.' + extension, text: raw}] : [];
}

function parse(file: TableSource): string[][] {
  const text = file.text.replace(/^\uFEFF/, '');
  if (/\.(csv|tsv)$/i.test(file.name)) return separated(text, /\.tsv$/i.test(file.name) ? '\t' : ',');
  // Use the original decimal text, even for IDs wider than a JS integer.
  // Numeric analysis applies its range checks separately, after parsing.
  const parseRecords = (json: string) =>
    JSON.parse(json, (_key, value, context) => (typeof value === 'number' ? context.source : value));
  let records: unknown;
  try {
    records = /\.jsonl$/i.test(file.name) ? text.trim().split(/\r?\n/).map(parseRecords) : parseRecords(text);
  } catch {
    throw Error('JSON の構文を確認してください。');
  }
  if (
    !Array.isArray(records) ||
    !records.length ||
    records.some(
      row =>
        !row ||
        typeof row !== 'object' ||
        Array.isArray(row) ||
        Object.values(row).some(v => v !== null && typeof v === 'object')
    )
  )
    throw Error('集計には同じ形式のレコードを並べた JSON 配列または JSONL を指定してください。');
  const names = [...new Set(records.flatMap(row => Object.keys(row)))];
  if (names.length > 32) throw Error('集計する列を32列以内にしてください。');
  return [names, ...records.map(row => names.map(name => (Object.hasOwn(row, name) ? String(row[name] ?? '') : '')))];
}

export function readTable(file: TableSource, options?: {oofEvidence?: boolean; allowEmpty?: boolean}): Table {
  const [header, ...rows] = parse(file);
  // Internal OOF evidence stores a prediction and a score for each trial.
  // Uploaded tables always use the original 32-column contract.
  const limit = options?.oofEvidence ? 208 : 32;
  if (
    !header?.length ||
    header.length > limit ||
    new Set(header).size !== header.length ||
    header.some(n => !n.trim() || n.length > 48 || /[\r\n\t]/.test(n)) ||
    (!rows.length && !options?.allowEmpty) ||
    rows.some(r => r.length !== header.length)
  )
    throw Error('先頭行に重複のない列名を置き、32列以内で各行の列数をそろえてください。');
  return {columns: header, rows};
}

function numeric(value: string) {
  const n = value.trim().normalize('NFKC');
  if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(n)) return null;
  const result = Number(n.replaceAll(',', ''));
  if (!Number.isFinite(result) || Math.abs(result) > Number.MAX_SAFE_INTEGER)
    throw Error('集計できる数値の範囲を超えています。');
  return result;
}

const format = (n: number) => Number(n.toFixed(6)).toString();
const columns = ['区分', '項目', '件数', '合計', '平均', '最小', '最大'];

export function summarizeTables(files: Input[], mission: string): SummaryTable {
  const compact = (s: string) =>
    s
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[\s「」『』"']/g, '');
  const request = compact(missionParts(mission).directive);
  const tables = tableInputs(files, mission);
  if (!tables.length) throw Error('集計するデータを CSV・TSV・JSON・JSONL のいずれかで添付してください。');
  const results: string[][] = [];
  let count = 0;
  for (const [index, file] of tables.entries()) {
    const {columns: header, rows} = readTable(file);
    count += rows.length;
    const group =
      header
        .map((name, index) => ({name: compact(name), index}))
        .filter(
          ({name}) =>
            name &&
            (['別', 'ごと', '毎', 'で分類', 'でグループ', 'で集計'].some(end => request.includes(name + end)) ||
              request.includes('by' + name))
        )
        .toSorted((a, b) => b.name.length - a.name.length)[0]?.index ?? -1;
    const numbers = header
      .map((_, i) => i)
      .filter(i => {
        if (i === group || /(?:番号|コード|郵便番号|^id|[_ -]id|識別子|[^\x00-\x7f]id)$/i.test(header[i])) return false;
        const values = rows.map(row => row[i]).filter(Boolean);
        return values.length && values.every(value => numeric(value) !== null);
      })
      .sort((a, b) => Number(request.includes(compact(header[b]))) - Number(request.includes(compact(header[a]))));
    const groups = new Map<string, string[][]>();
    if (group !== -1)
      for (const row of rows) {
        const label = row[group] || '(空欄)';
        if (!groups.has(label)) groups.set(label, []);
        groups.get(label)!.push(row);
      }
    const prefix = tables.length === 1 ? '' : '表' + (index + 1) + ' / ';
    for (const [key, subset] of [['全体', rows] as const, ...groups]) {
      const label = prefix + (subset === rows ? key : header[group] + '=' + key);
      if (label.length > 96) throw Error('区分名が長いため、集計キーを短くしてください。');
      if (!numbers.length) results.push([label, 'レコード', String(subset.length), '—', '—', '—', '—']);
      for (const i of numbers) {
        const series = subset
          .map(row => row[i])
          .filter(Boolean)
          .map(numeric)
          .filter(n => n !== null);
        const sum = series.reduce((s, n) => s + n, 0);
        if (Math.abs(sum) > Number.MAX_SAFE_INTEGER) throw Error('集計できる合計値の範囲を超えています。');
        results.push([
          label,
          header[i],
          String(series.length),
          ...(!series.length
            ? ['—', '—', '—', '—']
            : [sum, sum / series.length, Math.min(...series), Math.max(...series)].map(format))
        ]);
      }
      if (results.length > 200) throw Error('集計結果が200行を超えます。対象の列や区分を絞ってください。');
    }
  }
  return {count, columns, rows: results, tables: tables.length};
}

export function csvFor(table: Table, allColumns = false) {
  // Prevent spreadsheet formula execution for labels, preserving negative numbers.
  const cell = (value: string, i: number) => {
    const text =
      (i < 2 || allColumns) && !/^-\d+(?:\.\d+)?$/.test(value) && /^[\s\uFEFF]*[=+\-@＝＋－＠]/.test(value)
        ? "'" + value
        : value;
    return '"' + text.replaceAll('"', '""') + '"';
  };
  return '\uFEFF' + [table.columns, ...table.rows].map(row => row.map(cell).join(',')).join('\r\n') + '\r\n';
}

// Only compare rows of one measure from one table. Do not represent an
// empty cell as zero, or silently omit categories to fit a small chart.
export function comparisonFor(table?: SummaryTable): Comparison | undefined {
  if (table?.tables !== 1) return;
  const column = table.rows[0][1];
  const rows = table.rows.filter(([key, name]) => name === column && key.includes('='));
  if (rows.length < 2 || rows.length > 8) return;
  const items = rows.map(([key, , , total]) => ({name: key.slice(key.indexOf('=') + 1), value: Number(total)}));
  if (!items.every(item => Number.isFinite(item.value) && item.value >= 0) || items.every(item => item.value === 0))
    return;
  return {title: rows[0][0].split('=')[0] + '別の' + column + '合計', items};
}
