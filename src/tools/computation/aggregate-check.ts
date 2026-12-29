import type {Calculation, Table, TableRequirements} from '../../contracts/index.ts';
import {missionParts} from '../../planning/mission.ts';

// A replay can faithfully reproduce a wrong calculation. Only accept a
// source-side contract we can identify without running the proposed program
// or inferring a formula from the values in its result.
const scale = 1000000n;
// Each input has at most 20 whole digits. Summing an array can add up
// to 10 more (its length is below 2^32), without changing the scale.
function decimal(text: string, digits = 30) {
  const parts = /^(-?)(\d{1,30})(?:\.(\d{1,6}))?$/.exec(text.trim());
  if (!parts || parts[2].length > digits) return;
  return BigInt(parts[1] + parts[2] + (parts[3] ?? '').padEnd(6, '0'));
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
    const number = decimal(row[value], 20);
    if (number === undefined) return;
    bucket.sum += number;
    bucket.count++;
    if (id >= 0) bucket.ids.push(row[id]);
  }
  // The treatment of a group without valid records needs its own rule.
  if (!result.size || [...result.values()].some(b => !b.count)) return;
  return result;
}

// Consume a positive operation, then allow only known bookkeeping and
// presentation clauses. An unrecognized instruction anywhere (including
// after the column declaration) makes the whole calculation ineligible.
function understood(text: string, schema: TableRequirements, key: string, value: string, id?: string) {
  const request = text.replace(
    /^添付(?:の)?(?:入力|合成|サンプル|テスト)?(?:表|データ|ファイル|CSV|TSV|JSONL?)?(?:だけ|のみ)?(?:を使って|を使い|から|で|の|を)?/i,
    ''
  );
  const operation = ['別の', 'ごとの'].map(by => key + by + value + 'を集計').find(s => request.startsWith(s));
  if (!operation) return false;
  let rest = request
    .slice(operation.length)
    .replace(value + 'の空欄を除外', '')
    .replace(roundingRule, '')
    .replace(key + 'ごとに1行', '')
    .replace(key + '別に1行', '');
  if (id) {
    rest = rest.replace(id + 'の重複は最初の行だけ残', '');
    for (const column of schema.columns) rest = rest.replace(column.normalize('NFKC') + 'は採用した' + id + 'を', '');
  }
  // Parentheses may describe a transformation or a filter. Strip them
  // only when the instruction actually identifies the suffix as a unit.
  const measure = schema.chart?.label === key ? schema.chart.measure.normalize('NFKC') : undefined;
  const unit = measure?.match(/\(([^()]+)\)$/)?.[1];
  for (const column of schema.columns) {
    const name = column.normalize('NFKC');
    if (!/[()]/.test(name)) continue;
    if (
      !unit ||
      !rest.includes(unit + '単位で') ||
      !name.endsWith('(' + unit + ')') ||
      /[()]/.test(name.slice(0, -unit.length - 2))
    )
      return false;
  }
  if (measure) {
    rest = rest.replace(key + '別の' + measure.replace(/\([^()]+\)$/, ''), '');
    if (unit) rest = rest.replace(unit + '単位で', '');
  }
  const declaration = /(?:出力|結果|CSV)?の?列(?:名)?は順に(?:とします|にします|です|としてください)?/gi;
  const inclusion =
    /(?:ゼロ|0|負数|負の値|負額)(?:[とも]?(?:ゼロ|0|負数|負の値|負額))?[はもを]含め(?:ます|てください)/g;
  const separators = /[|;/]で区切(?:って|り)(?:列挙|記載)/g;
  const outputs =
    /CSV|TSV|JSONL?|棒グラフ|グラフ|比較|比べる|示す|報告書|レポート|作成|出力|結果|処理|基準|手順|方法|根拠/gi;
  const coordination =
    /計算|集計|検算|分担|担当|各?数値|原資料|入力表|たどれる|追跡できる|ように|(?:外部|Web)?検索は不要です/gi;
  return !rest
    .replace(declaration, '')
    .replace(inclusion, '')
    .replace(separators, '')
    .replace(outputs, '')
    .replace(coordination, '')
    .replace(/次に|してください|します|して|する|[しでをのはもとやに。、]/g, '');
}

// Reproduce the mask using only the known column declaration, not
// any other quoted data. A discrepancy may hide an operation or filter.
export function aggregateContext(mission: string, required: TableRequirements) {
  const {directive, instruction, material} = missionParts(mission);
  const declaration = required.extra.split('。').find(part => part.includes('「'));
  if (!declaration) return;
  const projection = directive.replace(declaration, () => declaration.replace(/「[^」]+」/g, ' '));
  const source = material.source;
  const tail = source?.startsWith(required.extra) ? source.slice(required.extra.length) : source;
  return {quotesOmitted: projection.normalize('NFKC').trim() !== instruction, tail};
}

export function checkAggregate(data: Calculation, table: Table, mission: string) {
  const {input, spec} = data;
  if (!spec.resultTable || !input || input.tables.length !== 1 || input.texts.length) return;
  const [source] = input.tables;
  const required = spec.resultTable;
  const instruction = input.instruction
    .normalize('NFKC')
    .replace(/\s/g, '')
    .replace(/「[^」]*」(?:、?「[^」]*」)*/g, '');
  const names = source.columns;
  if (names.some(name => name !== name.normalize('NFKC') || !/^[\p{L}\p{N}_]+$/u.test(name))) return;
  const pairs = names.flatMap(key =>
    names
      .filter(
        value =>
          key !== value &&
          required.columns.includes(key) &&
          ['別の', 'ごとの'].some(by => instruction.includes(key + by + value + 'を集計'))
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
  // An omitted tail can prevent a check but never supply the grouping
  // operation, policy or expected value.
  const context = aggregateContext(mission, required);
  if (!context || context.quotesOmitted) return;
  if (!understood(instruction + (context.tail ?? '').replace(/\s/g, ''), required, key, value, id)) return;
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
