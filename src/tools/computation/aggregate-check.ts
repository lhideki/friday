import type {Calculation, Table} from '../../contracts/index.ts';
import {missionParts} from '../../planning/mission.ts';

// A replay can faithfully reproduce a wrong calculation. Only accept a
// source-side contract we can identify without running the proposed program
// or inferring a formula from the values in its result.
const scale = 1000000n;
function decimal(text: string) {
  const value = text.trim();
  if (!/^-?\d{1,20}(?:\.\d{1,6})?$/.test(value)) return;
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(6, '0'));
}

function average(sum: bigint, count: number, digits: number) {
  const step = 10n ** BigInt(6 - digits);
  const divisor = step * BigInt(count);
  const absolute = sum < 0n ? -sum : sum;
  return ((absolute + divisor / 2n) / divisor) * step * (sum < 0n ? -1n : 1n);
}

type Bucket = {sum: bigint; count: number; ids: string[]; duplicates: number; missing: number};
type Field = {index: number; kind: string; agrees: (bucket: Bucket, cell: string) => boolean};
const roundingRule = /平均(?:値)?は小数第([1-7])位(?:を|で)四捨五入(?:し小数第([1-6])位まで)?/;

function fields(columns: string[], key: string, measure: string, instruction: string, id?: string) {
  const checks: Field[] = [];
  const rounding = instruction.match(roundingRule);
  if (rounding?.[2] && Number(rounding[2]) + 1 !== Number(rounding[1])) return [];
  const add = (index: number, kind: string, expected: (b: Bucket) => bigint) =>
    checks.push({index, kind, agrees: (b, cell) => decimal(cell) === expected(b)});
  columns.forEach((column, index) => {
    if (column === key) return;
    const label = column.normalize('NFKC').replace(/\([^()]+\)$/, '');
    const measureLabel = (op: string) =>
      label === op ||
      label === op + '値' ||
      (label.startsWith(op) && measure.endsWith(label.slice(op.length))) ||
      label === measure + op;
    if (measureLabel('合計')) add(index, 'sum', b => b.sum);
    else if (['件数', '行数'].includes(label)) add(index, 'count', b => BigInt(b.count) * scale);
    else if (measureLabel('平均') && rounding) {
      const digits = Number(rounding[1]) - 1;
      checks.push({
        index,
        kind: 'mean',
        agrees: (b, cell) =>
          decimal(cell) === average(b.sum, b.count, digits) &&
          (!rounding[2] || cell.trim().split('.')[1]?.length === digits)
      });
    } else if (id && label === '重複除外数') add(index, 'duplicates', b => BigInt(b.duplicates) * scale);
    else if (label === '欠損除外数') add(index, 'missing', b => BigInt(b.missing) * scale);
    else if (id) {
      const prefix = label + 'は採用した' + id + 'を';
      const separator = instruction.split(prefix)[1]?.match(/^([|;/])で区切/);
      if (separator)
        checks.push({
          index,
          kind: 'members',
          agrees: (b, cell) => {
            const entries = cell.split(separator[1]).map(value => value.trim());
            const values = new Set(entries);
            return (
              values.size === b.ids.length && entries.length === b.ids.length && b.ids.every(code => values.has(code))
            );
          }
        });
    }
  });
  return checks;
}

function groups(source: Table, key: number, value: number, id: number, skipBlanks: boolean) {
  const result = new Map<string, Bucket>();
  const seen = new Map<string, string>();
  for (const row of source.rows) {
    const label = row[key];
    if (!label || label.trim() !== label || /^[=+\-@＝＋－＠]/.test(label)) return;
    const bucket: Bucket = result.get(label) ?? {sum: 0n, count: 0, ids: [], duplicates: 0, missing: 0};
    result.set(label, bucket);
    if (id >= 0) {
      const code = row[id];
      if (!code || code.trim() !== code || /[|;/]/.test(code) || /^[=+\-@＝＋－＠]/.test(code)) return;
      if (seen.has(code)) {
        if (seen.get(code) !== label) return;
        bucket.duplicates++;
        continue;
      }
      seen.set(code, label);
    }
    if (skipBlanks && row[value] === '') {
      bucket.missing++;
      continue;
    }
    const number = decimal(row[value]);
    if (number === undefined) return;
    bucket.sum += number;
    bucket.count++;
    if (id >= 0) bucket.ids.push(row[id]);
  }
  // The treatment of a group without valid records needs its own rule.
  if (!result.size || [...result.values()].some(b => !b.count)) return;
  return result;
}

export function checkAggregate(data: Calculation, table: Table, mission: string) {
  const {input, spec} = data;
  if (!spec.resultTable || !input || input.tables.length !== 1 || input.texts.length) return;
  const [source] = input.tables;
  const required = spec.resultTable;
  const instruction = input.instruction
    .normalize('NFKC')
    .replace(/\s/g, '')
    .replace(/「[^」]*」/g, '');
  const names = source.columns;
  if (names.some(name => name !== name.normalize('NFKC') || !/^[\p{L}\p{N}_]+$/u.test(name))) return;
  const pairs = names.flatMap(key =>
    names
      .filter(
        value =>
          key !== value &&
          required.columns.includes(key) &&
          ['別の', 'ごとの'].some(by => {
            const at = instruction.indexOf(key + by + value + 'を集計');
            return at === 0 || (at > 0 && /[、。をのでらてはに]/.test(instruction[at - 1]));
          })
      )
      .map(value => ({key, value}))
  );
  if (pairs.length !== 1) return;
  const [{key, value}] = pairs;
  const ids = names.filter(name => instruction.includes(name + 'の重複は最初の行だけ残'));
  const id = ids[0];
  if (ids.length > 1 || id === value || id === key) return;
  const blank = value + 'の空欄を除外';
  const skipBlanks = instruction.includes(blank);
  if (id && skipBlanks && !instruction.includes('最初の行だけ残し、次に' + blank)) return;
  // Explicit transformations, filters and policies we cannot reconstruct
  // must not cause false failures or be credited as independent checks.
  // A source passage cannot add a grouping or authorize tools. If it
  // contains a possible restriction omitted by the bounded handoff, abstain.
  const {source: material} = missionParts(mission).material;
  const tail = material?.startsWith(required.extra) ? material.slice(required.extra.length) : material;
  if (tail && /[\d０-９]|対象|指定|行|列|範囲|[<=>%]/.test(tail)) return;
  const rest =
    instruction
      .replace(id ? id + 'の重複は最初の行だけ残' : '', '')
      .replace(blank, '')
      .replace(/添付[^。、]{0,16}?(?:だけ|のみ)(?=を使|で|から)/, '')
      .replace(roundingRule, '')
      .replace(/(?:別|ごと)に1行(?!\d)/, '') + (tail ?? '');
  if (
    /重複|欠損|空欄|除外|除く|除き|限[定りっら]|のみ|だけ|条件|場合|例え|以[上下外]|未満|超え|絞|補正|換算|加重|上位|下位|切り|四捨五入|フィルタ|期間|ない|ません|含めず|省き|合計行|小計|[\d<=>%]/.test(
      rest
    )
  )
    return;
  const checks = fields(required.columns, key, value, instruction, id);
  if (!checks.length) return;
  const expected = groups(source, names.indexOf(key), names.indexOf(value), names.indexOf(id), skipBlanks);
  if (!expected) return;
  const scope = {groups: expected.size, columns: checks.map(c => c.index + 1)};
  const labels = new Set<string>();
  const column = table.columns.indexOf(key);
  if (table.rows.length !== expected.size) return {...scope, problem: 'aggregate_groups'};
  for (const row of table.rows) {
    const label = row[column];
    const bucket = expected.get(label);
    if (!bucket || labels.has(label)) return {...scope, problem: 'aggregate_groups'};
    labels.add(label);
    for (const check of checks)
      if (!check.agrees(bucket, row[check.index])) return {...scope, problem: 'aggregate_' + check.kind};
  }
  return {...scope, problem: undefined};
}
