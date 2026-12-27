import type {GroupSplit, Labeled, Scored, ValidationRow} from '../../../contracts/index.ts';
import {score} from './experiment.ts';

// Sensitivity check only. Infer groups without labels, using repeated,
// high-cardinality strings and their comma-separated leading components.
// Unite overlapping keys before assigning whole groups to balanced folds.
export function groupedValidation(rows: Labeled[], features: string[], count: number): GroupSplit | undefined {
  const parent = rows.map((_, i) => i);
  const root = (i: number) => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  for (const field of features) {
    const values = rows.map(r => r.fields[field].trim().toLowerCase());
    if (values.every(v => !v || Number.isFinite(Number(v)))) continue;
    const keys = [values];
    if (values.some(v => v.includes(','))) keys.push(values.map(v => v.split(',', 1)[0].trim()));
    for (const column of keys) {
      const first = new Map<string, number>(),
        links: [number, number][] = [];
      column.forEach((v, i) => {
        if (!v) return;
        if (first.has(v)) links.push([i, first.get(v)!]);
        else first.set(v, i);
      });
      if (first.size < Math.max(8, (first.size + links.length) / 4) || links.length < 3) continue;
      for (const [a, b] of links) parent[root(a)] = root(b);
    }
  }
  const groups = Map.groupBy(rows, (_, i) => root(i));
  if (groups.size < count || groups.size === rows.length) return;
  const folds: Labeled[][] = Array.from({length: count}, () => []);
  for (const group of [...groups.values()].sort((a, b) => b.length - a.length))
    folds.reduce((a, b) => (a.length <= b.length ? a : b)).push(...group);
  if (folds.some(f => !f.length || f.length > rows.length / 2)) return;
  return {folds, groups: groups.size};
}

export function groupScores(
  {folds, groups}: GroupSplit,
  rows: ValidationRow[],
  values?: number[][],
  threshold?: number
) {
  const byId = new Map(rows.map(r => [r.id, r]));
  const predictions: Scored[] = [];
  folds.forEach((fold, i) =>
    fold.forEach(({id, y}, j) => {
      const row = byId.get(id);
      if (!row) throw Error('検証する行がありません。');
      if (values && threshold !== undefined) {
        row.groupFold = i + 1;
        row.groupPrediction = Number(values[i][j] >= threshold);
      }
      if (row.groupFold !== i + 1 || typeof row.groupPrediction !== 'number' || ![0, 1].includes(row.groupPrediction))
        throw Error('補助評価の分割を確認できません。');
      predictions.push({y, predicted: row.groupPrediction});
    })
  );
  return {groups, folds: folds.length, ...score(predictions)};
}
