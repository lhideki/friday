import type {Candidate, Example, Forest, Labeled, PredictionSpec} from '../../../contracts/index.ts';

interface ModelInput {
  spec: PredictionSpec;
  features: string[];
}
type Predictor = (row: Example) => number;
type Tree = {probability: number} | {column: number; threshold: number; left: Tree; right: Tree};

// All preprocessing is fitted exclusively on the current training partition.
// The label and record identifier never enter the feature vector.
export function randomSource(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

function number(text: string) {
  if (!text || !Number.isFinite(Number(text)) || Math.abs(Number(text)) > 1e12) return NaN;
  return Number(text);
}

// Repeated tokens in free text can generalize to new records. Ignore
// unique identifiers, rare tokens and very high-cardinality categories.
const words = (text: string) => new Set(text.toLowerCase().match(/\p{L}{2,}/gu) ?? []);

function encoder(rows: Labeled[], features: string[]): (row: Example) => number[] {
  const columns: ((fields: Example['fields']) => number)[] = [];
  for (const key of features) {
    const values = new Set(rows.map(r => r.fields[key]).filter(Boolean));
    if (!values.size) continue;
    if ([...values].every(v => Number.isFinite(number(v)))) {
      columns.push(
        f => number(f[key]),
        f => Number(!f[key])
      );
    } else if (values.size <= 16) {
      for (const v of values) columns.push(f => Number(f[key] === v));
      columns.push(f => Number(!f[key]));
    } else {
      const counts = new Map<string, number>();
      for (const row of rows)
        for (const token of words(row.fields[key])) counts.set(token, (counts.get(token) ?? 0) + 1);
      const common = [...counts]
        .filter(([, count]) => count >= Math.max(5, rows.length * 0.03) && count < rows.length)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6);
      for (const [token] of common) columns.push(f => Number(words(f[key]).has(token)));
      columns.push(f => Number(!f[key]));
    }
  }
  const usable = columns
    .filter(get => {
      const first = get(rows[0].fields);
      return rows.some(r => !Object.is(get(r.fields), first));
    })
    .slice(0, 96);
  return r => usable.map(get => get(r.fields));
}

function matrix(rows: Labeled[], data: ModelInput) {
  const encode = encoder(rows, data.features);
  const raw = rows.map(encode);
  const scales = raw[0].map((_, i) => {
    const column = raw
      .map(v => v[i])
      .filter(Number.isFinite)
      .sort((a, b) => a - b);
    const median = column[Math.floor(column.length / 2)] ?? 0;
    const std = Math.sqrt(column.reduce((sum, x) => sum + (x - median) ** 2, 0) / raw.length) || 1;
    return {median, std};
  });
  const scale = (values: number[]) =>
    values.map((x, i) => (Number.isFinite(x) ? Math.max(-6, Math.min(6, (x - scales[i].median) / scales[i].std)) : 0));
  return {x: raw.map(scale), y: rows.map(r => r.y), transform: (r: Example) => scale(encode(r))};
}

function logistic({x, y, transform}: ReturnType<typeof matrix>, penalty: number): Predictor {
  const weights: number[] = Array(x[0].length).fill(0);
  let bias = 0;
  function probability(v: number[]) {
    let z = bias;
    for (let j = 0; j < v.length; j++) z += v[j] * weights[j];
    return 1 / (1 + Math.exp(-z));
  }
  const rate = 2 / (1 + x.reduce((sum, row) => sum + row.reduce((s, v) => s + v * v, 0), 0) / x.length);
  for (let step = 0; step < 180; step++) {
    const gradient = weights.map(w => w * penalty * x.length);
    let error = 0;
    for (let i = 0; i < x.length; i++) {
      const residual = probability(x[i]) - y[i];
      error += residual;
      for (let j = 0; j < weights.length; j++) gradient[j] += residual * x[i][j];
    }
    bias -= (rate * error) / x.length;
    for (let j = 0; j < weights.length; j++) weights[j] -= (rate * gradient[j]) / x.length;
  }
  return row => probability(transform(row));
}

// Bootstrap trees. At each node sample features without replacement and
// select the split with the greatest reduction in weighted Gini impurity.
function forest({x, y, transform}: ReturnType<typeof matrix>, {depth, leaf, trees}: Forest, seed: number): Predictor {
  const random = randomSource(seed);
  const dimensions = x[0].map((_, j) => j);
  const width = Math.ceil(Math.sqrt(dimensions.length));
  function grow(ids: number[], level: number): Tree {
    const n = ids.length;
    const total = ids.reduce((sum, i) => sum + y[i], 0);
    const stop = {probability: total / n};
    if (!total || total === n || level >= depth || n < 2 * leaf) return stop;
    let best = (total * total) / n + 1e-10,
      column = -1,
      threshold = 0;
    const order = dimensions.slice();
    for (let j = 0; j < order.length && (j < width || column === -1); j++) {
      const k = j + Math.floor(random() * (order.length - j));
      [order[j], order[k]] = [order[k], order[j]];
      const feature = order[j];
      const sorted = ids.toSorted((a, b) => x[a][feature] - x[b][feature]);
      let left = 0;
      for (let split = 1; split <= n - leaf; split++) {
        left += y[sorted[split - 1]];
        if (split < leaf) continue;
        const lo = x[sorted[split - 1]][feature],
          hi = x[sorted[split]][feature];
        if (lo === hi) continue;
        const gain = (left * left) / split + (total - left) ** 2 / (n - split);
        if (gain > best) {
          best = gain;
          column = feature;
          threshold = (lo + hi) / 2;
        }
      }
    }
    if (column < 0) return stop;
    const l: number[] = [],
      r: number[] = [];
    for (const i of ids) (x[i][column] <= threshold ? l : r).push(i);
    if (!l.length || !r.length) return stop;
    return {column, threshold, left: grow(l, level + 1), right: grow(r, level + 1)};
  }
  const roots = Array.from({length: trees}, () =>
    grow(
      x.map(() => Math.floor(random() * x.length)),
      0
    )
  );
  return row => {
    const v = transform(row);
    let sum = 0;
    for (let node of roots) {
      while ('left' in node) node = v[node.column] <= node.threshold ? node.left : node.right;
      sum += node.probability;
    }
    return sum / roots.length;
  };
}

export function candidates(spec: PredictionSpec, rounds: number): Candidate[] {
  const options: Candidate[] = [{id: 'majority', name: '多数派', method: 'majority', round: 1}];
  options.push({id: 'logistic', name: 'ロジスティック回帰', method: 'logistic', penalty: 0.01, round: 1});
  const trials = [
    [5, 5],
    [8, 3],
    [11, 2],
    [7, 8],
    [13, 1],
    [9, 4]
  ];
  for (const [index, [depth, leaf]] of trials.slice(0, rounds).entries())
    options.push({
      id: 'rf' + depth,
      name: 'ランダムフォレスト(深さ' + depth + ')',
      method: 'forest',
      depth,
      leaf,
      trees: 64,
      round: index + 1
    });
  // Fix the extra candidates before the first fold. They share the same
  // partitions and tie-breaking as the original search.
  if (spec.extendedSearch)
    for (const [i, penalty] of [0.001, 0.1].slice(0, rounds - 1).entries())
      options.push({
        id: 'logistic' + (i + 2),
        name: 'ロジスティック回帰(L2 ' + penalty + ')',
        method: 'logistic',
        penalty,
        round: i + 2,
        extra: true
      });
  return options;
}

export function fit(candidate: Candidate, rows: Labeled[], data: ModelInput): Predictor {
  const m = candidate.method === 'majority' ? undefined : matrix(rows, data);
  // A rare feature may be absent in one training fold. In that fold
  // fall back to its training prevalence without peeking at held-out rows.
  if (!m?.x[0].length) {
    const mean = rows.reduce((s, r) => s + r.y, 0) / rows.length;
    return () => mean;
  }
  if (candidate.method === 'logistic') return logistic(m, candidate.penalty);
  if (candidate.method !== 'forest') throw Error('未知の学習手法です。');
  return forest(m, candidate, data.spec.seed);
}
