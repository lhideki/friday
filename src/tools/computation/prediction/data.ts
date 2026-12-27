import type {
  Dataset,
  Example,
  Labeled,
  Metric,
  MetricGoal,
  PredictionData,
  Scores,
  Table,
  TableSource
} from '../../../contracts/index.ts';
import {checksum} from '../../digest.ts';
import {readTable} from '../tabular.ts';

const identifier = /^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,63}$/u;
export const metricNames: Record<Metric, string> = {
  accuracy: '正解率',
  precision: '適合率',
  recall: '再現率',
  f1: 'F1'
};
const metricPattern =
  /(?<![a-z0-9])(?:正解率|適合率|再現率|accuracy|precision|recall|f1(?:スコア|[\s-]*score)?)(?![a-z0-9])/gi;
const metricKey = (token: string) =>
  (Object.keys(metricNames) as Metric[]).find(k => token === metricNames[k] || token.toLowerCase().startsWith(k));

// Only bind a number next to a metric in the instruction. A reported score,
// a model decision threshold and the budget are not performance goals.
export function metricGoal(text: string, metric?: string): MetricGoal | undefined {
  const normalized = text.normalize('NFKC').toLowerCase();
  for (const hit of [...normalized.matchAll(metricPattern)].reverse()) {
    const key = metricKey(hit[0]);
    if (!key || (metric && metric !== key)) continue;
    const before = normalized.slice(0, hit.index).trimEnd();
    const after = normalized.slice(hit.index + hit[0].length).replace(/\s+/g, '');
    const match = after.match(
      /^(?:の)?(目標値?|target)?(?:は|を|が|:|of|is)?(>=|≥|≧|>|atleast|above|over)?(\d+(?:\.\d+)?|\.\d+)(%?)(以上|を?超(?:え|す)?|より大き|を目指|を達成)?/
    );
    if (!match) continue;
    const [phrase, objective, op, number, percent, suffix] = match;
    if (!op && !suffix && !objective && !/(?:目標値?(?:は|に|:)?|target|achieve)\s*$/i.test(before)) continue;
    if (/^(?:は|を)?(?:不要|目指さない|求めない|にしない|は例|の例)/.test(after.slice(phrase.length))) continue;
    const value = Number(number) / (percent ? 100 : 1);
    if (value > 1) continue;
    const strict = op === '>' || op === 'above' || op === 'over' || /超|より大き/.test(suffix ?? '');
    return {metric: key, operator: strict ? '>' : '>=', value};
  }
  return undefined;
}

export const goalLabel = (goal: MetricGoal) => metricNames[goal.metric] + ' ' + goal.operator + ' ' + goal.value;
export const meetsGoal = (goal: MetricGoal, score: number) =>
  goal.operator === '>' ? score > goal.value : score >= goal.value;
export function goalResult(goal: MetricGoal, development: Pick<Scores, Metric>, validation: Pick<Scores, Metric>) {
  const value = validation[goal.metric];
  return {
    ...goal,
    development: development[goal.metric],
    validation: value,
    achieved: meetsGoal(goal, value),
    gap: Math.max(0, goal.value - value)
  };
}

// Mentioning a secondary metric in a reporting request must not change the
// optimization objective. Only explicit priorities override the default.
export function metricRequest(text: string) {
  const normalized = text.normalize('NFKC').toLowerCase();
  const hits = [...normalized.matchAll(metricPattern)];
  for (const hit of hits.reverse()) {
    const before = normalized.slice(0, hit.index).replace(/\s/g, '');
    const after = normalized.slice(hit.index + hit[0].length).replace(/\s/g, '');
    if (
      /(?:評価指標|選択基準|最適化指標)(?:は|を|:)?$|(?:maximi[sz]e|optimi[sz]e(?:for)?|prioriti[sz]e|highest|best)$/.test(
        before
      ) ||
      /^(?:を|の|で|に)?(?:最優先|優先|重視|向上|高め|最大|改善|最適化|評価指標|変更|切り替え)/.test(after)
    ) {
      return metricKey(hit[0]);
    }
  }
  return metricGoal(text)?.metric;
}
function read(file: TableSource) {
  const {columns, rows} = readTable(file);
  if (rows.length > 2000) throw Error('学習用と予測用の表はそれぞれ2,000行以内にしてください。');
  return {columns, rows, hash: checksum(file.text)};
}

function pairedTables(files: TableSource[]) {
  if (files.length !== 2) throw Error('学習用と予測用の表を1件ずつ添付するか、登録データを指定してください。');
  const [train, test] = files.map(read).sort((a, b) => b.columns.length - a.columns.length);
  const extra = train.columns.filter(c => !test.columns.includes(c));
  if (extra.length !== 1 || train.columns.length !== test.columns.length + 1)
    throw Error('学習用の表だけに目的変数を1列含め、ほかの列名は予測用とそろえてください。');
  return {train, test, target: extra[0]};
}

// Infer a binary objective only from a labeled table and its matching query.
export function hasBinaryTarget(files: TableSource[]) {
  if (files.length !== 2) return false;
  try {
    const {train, target} = pairedTables(files);
    const index = train.columns.indexOf(target);
    const labels = new Set(train.rows.map(row => row[index].trim()));
    return labels.size === 2 && labels.has('0') && labels.has('1');
  } catch {
    // Each executor validates its full input before any paid work.
    return false;
  }
}

export function predictionData(input: Dataset, metric: Metric = 'accuracy'): PredictionData {
  const {train, test, target} = pairedTables(input.files);
  const key = input.id ?? test.columns.find(n => /^id$/i.test(n)) ?? test.columns.find(n => /(?:Id|ID|_id)$/u.test(n));
  if ((key && !test.columns.includes(key)) || (input.target && target !== input.target))
    throw Error('ID と目的変数の指定を確認してください。');
  const id = key ?? 'RowId';
  if (
    !identifier.test(target) ||
    !identifier.test(id) ||
    [id, 'probability1'].some(k => k.toLowerCase() === target.toLowerCase()) ||
    ['actual', 'predicted', 'baseline', 'probability1'].includes(id.toLowerCase())
  )
    throw Error('目的変数には ID と異なる英数字や日本語の列名を指定してください。');
  const features = test.columns.filter(n => n !== key);
  if (!features.length) throw Error('予測に使う説明変数がありません。');
  const ids = new Set<string>();
  function decode(table: Table, training: true): Labeled[];
  function decode(table: Table, training: false): Example[];
  function decode({rows, columns}: Table, training: boolean) {
    return rows.map((row, index) => {
      const value = key ? row[columns.indexOf(key)] : String(index + 1);
      if (!identifier.test(value) || (key && ids.has(value)))
        throw Error('ID は重複しない英数字や日本語で指定してください。');
      ids.add(value);
      const y = training ? row[columns.indexOf(target)].trim() : undefined;
      if (training && y !== '0' && y !== '1')
        throw Error('学習用の目的変数は空欄のない 0 または 1 で指定してください。');
      const fields = Object.fromEntries(features.map(c => [c, row[columns.indexOf(c)].trim()]));
      return {id: value, fields, ...(training ? {y: Number(y)} : {})};
    });
  }
  const labeled = decode(train, true);
  const unlabeled = decode(test, false);
  if ([0, 1].some(y => labeled.filter(r => r.y === y).length < 10))
    throw Error('分割評価には学習用の 0 と 1 がそれぞれ10件以上必要です。');
  if (features.every(k => labeled.every(r => r.fields[k] === labeled[0].fields[k])))
    throw Error('学習用の説明変数に変化がありません。値の異なる列が必要です。');
  const spec = {
    dataset: input.name,
    ...(input.source ? {source: input.source} : {}),
    labels: input.labels ?? ['0', '1'],
    trainHash: train.hash,
    testHash: test.hash,
    target,
    id,
    train: labeled.length,
    test: unlabeled.length,
    seed: 42,
    folds: 5,
    holdoutFraction: 0.2,
    threshold: 0.5,
    metric
  };
  return {spec, labeled, unlabeled, features};
}
