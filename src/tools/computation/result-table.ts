import type {Comparison, Table, TableRequirements} from '../../contracts/index.ts';
import {missionParts} from '../../planning/mission.ts';

// Require one explicit grouping key and one explicit measure. A unit in
// parentheses may be absent from the request but stays on the chart.
function requestedBars(instruction: string, columns: string[]) {
  const clauses = instruction.split(/[。、,\n]/).filter(s => s.includes('棒グラフ'));
  if (clauses.length !== 1 || /不要|なし|使わず|除く|禁止|以外|作成しない/.test(clauses[0])) return;
  const normalized = columns.map(c => c.normalize('NFKC'));
  const labels = normalized.filter(key => clauses[0].includes(key + '別の'));
  if (labels.length !== 1) return;
  const after = clauses[0].split(labels[0] + '別の')[1];
  const measures = normalized.filter(key => {
    const name = key.replace(/\([^()]+\)$/, '');
    return (
      key !== labels[0] &&
      [key, name].some(value => after.startsWith(value + 'を') || after.startsWith(value + 'の棒グラフ'))
    );
  });
  if (measures.length !== 1) return;
  return {label: columns[normalized.indexOf(labels[0])], measure: columns[normalized.indexOf(measures[0])]};
}

// Only a positive, ordered declaration can constrain output. Reject
// examples, source delimiters, nested quotes and ambiguous continuations.
// Neither the original attachment nor a cell is read here.
const declaration =
  /(?:^|、)(?:出力|結果|CSV)?(?:の)?列(?:名)?は順に(「.+」)(?:とします|にします|です|としてください)?$/i;
const rule = /除外|重複|欠損|空欄|含め|小数|四捨五入|切り上げ|切り捨て|区切|列挙|並べ替え|昇順|降順/;
const field = /^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_ .%/()（）％\-]{0,47}$/u;

export function tableRequirements(mission: string): TableRequirements | undefined {
  const {instruction, directive, material} = missionParts(mission);
  if (!instruction.includes('添付')) return;
  // An instruction for an uploaded table can continue on the same line
  // after a polite sentence ending. It cannot grant search or other tools.
  const source = material.source;
  const continued = source && directive.endsWith('。') && mission.trim().startsWith(directive + source);
  const line = (continued ? directive + source : directive).split(/[\r\n\t,:：，]/, 1)[0];
  let extra = '';
  let columns: string[] | undefined;
  for (const clause of line.matchAll(/[^。]+/g)) {
    const sentence = clause[0];
    const continuation = clause.index >= directive.length;
    if (
      sentence.length > 1024 ||
      /例えば|たとえば|例示|場合|ならば|以下の|原文|本文|資料中|[\x60"『』“”{}]/.test(sentence)
    )
      break;
    const match = declaration.exec(sentence);
    if (match) {
      if (columns || /[「」]/.test(sentence.slice(0, match.index))) return;
      const prefix = sentence.slice(0, match.index);
      if (continuation && prefix && !/^(?:CSV|結果|出力|表).{0,40}\d+行(?:で|ずつ)?$/i.test(prefix)) return;
      columns = match[1].slice(1, -1).split(/」\s*、?\s*「/);
      if (columns.length > 32 || new Set(columns).size !== columns.length || !columns.every(name => field.test(name)))
        return;
      extra += (continuation ? sentence : match[0].replace(/^、/, '')) + '。';
    } else if (continuation) {
      if (
        sentence.length > 160 ||
        /[「」]|検索|送信|アップロード|https?|\bweb\b/i.test(sentence) ||
        !rule.test(sentence) ||
        !/(?:ます|ません|ください|下さい|する|こと|です)$/.test(sentence)
      )
        break;
      extra += sentence + '。';
    }
  }
  if (!columns || extra.length > 2048) return;
  const chart = requestedBars(instruction, columns);
  return {columns, extra, ...(chart ? {chart} : {})};
}

export function checkTable(required: TableRequirements, table: Table): {problem?: string; comparison?: Comparison} {
  const {columns, rows} = table;
  if (columns.length !== required.columns.length || columns.some((c, i) => c !== required.columns[i]))
    return {problem: 'output_columns'};
  const {chart} = required;
  if (!chart) return {};
  const key = columns.indexOf(chart.label);
  const value = columns.indexOf(chart.measure);
  const invalid = {problem: 'chart_data'};
  // Stay within the report renderer's label and precision limits. Keep
  // every row, including zeroes, or fail without inventing a partial chart.
  if (key < 0 || value < 0 || rows.length < 2 || rows.length > 8) return invalid;
  const items = rows.map(row => ({name: row[key], value: Number(row[value])}));
  const valid = items.every((item, i) => {
    const raw = rows[i][value];
    return (
      item.name.trim() &&
      Array.from(item.name).length <= 12 &&
      !/[\x00-\x1f]/.test(item.name) &&
      /^\d+(?:\.\d{1,6})?$/.test(raw) &&
      item.value <= Number.MAX_SAFE_INTEGER &&
      item.value.toFixed(raw.split('.')[1]?.length ?? 0) === raw.replace(/^0+(?=\d)/, '')
    );
  });
  if (
    !valid ||
    new Set(items.map(item => item.name.trim())).size !== rows.length ||
    items.every(item => item.value === 0)
  )
    return invalid;
  return {comparison: {title: chart.label + '別の' + chart.measure, items}};
}
