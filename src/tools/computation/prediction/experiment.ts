import type {
  Assessed,
  Candidate,
  Forest,
  Labeled,
  Logistic,
  PredictionData,
  PredictionMetrics,
  PredictionSpec,
  Ranking,
  Scored,
  Scores,
  TrainingData,
  Trial,
  ValidationRow
} from '../../../contracts/index.ts';
import {candidates, fit, randomSource} from './classifier.ts';
import {goalResult} from './data.ts';

type Variant = (Forest | Logistic) & {threshold: number; reason: string};
type OnTrial = (trial: Trial) => void;

export function partition({spec, labeled}: Pick<TrainingData, 'spec' | 'labeled'>) {
  const random = randomSource(spec.seed);
  const holdout: Labeled[] = [],
    folds: Labeled[][] = Array.from({length: spec.folds}, () => []);
  for (const y of [0, 1]) {
    const group = labeled.filter(r => r.y === y);
    for (let i = group.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [group[i], group[j]] = [group[j], group[i]];
    }
    holdout.push(...group.splice(0, Math.round(group.length * spec.holdoutFraction)));
    group.forEach((r, i) => folds[i % spec.folds].push(r));
  }
  return {holdout, folds};
}

export function score(rows: Scored[]): Scores {
  let tp = 0,
    tn = 0,
    fp = 0,
    fn = 0;
  for (const {y, predicted} of rows) {
    if (y === 1) predicted === 1 ? tp++ : fn++;
    else predicted === 1 ? fp++ : tn++;
  }
  const ratio = (a: number, b: number) => (b ? a / b : 0);
  return {
    count: rows.length,
    correct: tp + tn,
    accuracy: ratio(tp + tn, rows.length),
    precision: ratio(tp, tp + fp),
    recall: ratio(tp, tp + fn),
    f1: ratio(2 * tp, 2 * tp + fp + fn),
    tp,
    tn,
    fp,
    fn
  };
}

// Use only out-of-fold errors to propose the next experiment. Replaying
// the same policy on oof.csv lets the verifier reconstruct every decision.
function hypothesis(spec: PredictionSpec, results: Assessed[], iteration: number) {
  const best = results.filter(c => c.method !== 'majority').reduce((a, b) => (b[spec.metric] > a[spec.metric] ? b : a));
  const {method, depth, leaf, trees, penalty} = best;
  if (method !== 'forest' && method !== 'logistic') return;
  const threshold = best.threshold ?? spec.threshold;
  const initial =
    method === 'forest' ? ({method, depth, leaf, trees, threshold} as const) : ({method, penalty, threshold} as const);
  const lower = spec.metric === 'recall' || (spec.metric !== 'precision' && best.fn >= best.fp);
  const thresholdTrials = [25, 50, 100, 150, 200, 250, 300, 350]
    .flatMap(n => [lower ? -n : n, lower ? n : -n])
    .map(n => {
      const value = (Math.round(threshold * 1000) + n) / 1000;
      return {
        ...initial,
        threshold: value,
        reason: (n < 0 ? '見逃し' : '誤検出') + 'を減らすため判定値を ' + value + ' に変更します。'
      };
    })
    .filter(c => c.threshold >= 0.15 && c.threshold <= 0.85);
  // Increase leaf support when allowing deeper trees. Keep the number of
  // trees and seed fixed so that the comparison isolates this trade-off.
  const capacity: Variant[] =
    method === 'forest'
      ? [1, -1, 2, -2]
          .map(step => ({
            method,
            threshold,
            trees,
            depth: depth + step,
            leaf: Math.max(1, leaf + step),
            reason:
              '木の深さを ' +
              (depth + step) +
              '、葉の最小件数を ' +
              Math.max(1, leaf + step) +
              ' に変え、分割ごとの誤りを比較します。'
          }))
          .filter(c => c.depth >= 3 && c.depth <= 15)
      : [0.5, 2, 0.2, 5]
          .map(factor => ({
            method,
            threshold,
            penalty: Number((penalty * factor).toPrecision(3)),
            reason: '正則化の強さを ' + factor + ' 倍に変え、開発時の成績を比較します。'
          }))
          .filter(c => c.penalty >= 0.0001 && c.penalty <= 1);
  const options: Variant[] = iteration % 2 ? [...thresholdTrials, ...capacity] : [...capacity, ...thresholdTrials];
  const next = options.find(
    c =>
      !results.some(
        r =>
          r.method === c.method &&
          r.depth === c.depth &&
          r.leaf === c.leaf &&
          r.trees === c.trees &&
          r.penalty === c.penalty &&
          (r.threshold ?? spec.threshold) === c.threshold
      )
  );
  if (!next) return;
  const name =
    (method === 'forest' ? 'RF 深さ' + next.depth + '・葉' + next.leaf : 'ロジスティック L2 ' + next.penalty) +
    ' / 判定値 ' +
    next.threshold;
  return {id: 'trial' + iteration, name, adaptive: true, parent: best.id, round: iteration, ...next};
}

export function assessment(spec: PredictionSpec, rows: ValidationRow[], candidate: Candidate): Assessed {
  const predictions = rows.map(row => ({fold: row.fold, y: row.y, predicted: Number(row[candidate.id])}));
  const folds = Array.from(
    {length: spec.folds},
    (_, i) => score(predictions.filter(r => r.fold === i + 1))[spec.metric]
  );
  return {...candidate, folds, ...score(predictions)};
}

export function rank(
  spec: PredictionSpec,
  rounds: number,
  rows: ValidationRow[],
  evaluate?: (c: Candidate) => void,
  notify?: OnTrial
): Ranking {
  const assess = (candidate: Candidate) => {
    evaluate?.(candidate);
    return assessment(spec, rows, candidate);
  };
  const results = candidates(spec, rounds).map(assess);
  // Strict improvement only. Earlier, simpler candidates win ties.
  let best = results.reduce((a, b) => (b[spec.metric] > a[spec.metric] ? b : a));
  if (!spec.searchPatience) return {results, best: best.id};
  const trials: Trial[] = [];
  let stale = 0;
  // oof.csv uses one column per candidate plus id, y, fold. Keep every
  // decision replayable within the same 32-column input contract.
  while (stale < spec.searchPatience && best[spec.metric] < 1 && results.length < 29) {
    const next = hypothesis(spec, results, trials.length + 1);
    if (!next) break;
    const candidate = assess(next);
    results.push(candidate);
    const before = best[spec.metric],
      value = candidate[spec.metric],
      accepted = value > before;
    if (accepted) {
      best = candidate;
      stale = 0;
    } else stale++;
    const trial = {id: next.id, parent: next.parent, reason: next.reason, metric: spec.metric, before, value, accepted};
    trials.push(trial);
    notify?.(trial);
  }
  const stop =
    best[spec.metric] === 1
      ? '開発時の指標が上限に達しました。'
      : stale >= spec.searchPatience
        ? '異なる候補を ' + stale + ' 件続けて試しても改善しなかったため、探索を終了しました。'
        : results.length >= 29
          ? '比較結果を検算できる候補数の上限に達しました。'
          : '比較できる別の条件がなくなりました。';
  return {results, best: best.id, search: {trials, stop}};
}

const csv = (head: string[], rows: (number | string)[][]) => [head, ...rows].map(r => r.join(',')).join('\n') + '\n';
export const json = (value: unknown) => JSON.stringify(value, null, 2);
export const resultsCSV = (results: Assessed[]) =>
  csv(
    ['model', 'round', ...results[0].folds.map((_, i) => 'fold' + (i + 1)), 'accuracy', 'precision', 'recall', 'f1'],
    results.map(r => [r.id, r.round, ...r.folds, r.accuracy, r.precision, r.recall, r.f1])
  );

// The selector has no access to the final holdout or the prediction table.
export function compare({spec, features, labeled}: TrainingData, rounds: number, notify?: OnTrial) {
  const {folds} = partition({spec, labeled});
  const rows: ValidationRow[] = folds.flatMap((fold, i) => fold.map(({id, y}) => ({id, y, fold: i + 1})));
  const training = folds.map((_, i) => folds.filter((_, j) => j !== i).flat());
  const probabilities = new Map<string, number[]>();
  const ranking = rank(
    spec,
    rounds,
    rows,
    candidate => {
      // Reuse predictions when testing a different decision threshold.
      const {method, depth, leaf, trees, penalty} = candidate;
      const key = JSON.stringify([method, depth, leaf, trees, penalty]);
      if (!probabilities.has(key))
        probabilities.set(
          key,
          folds.flatMap((fold, i) => {
            const predict = fit(candidate, training[i], {spec, features});
            return fold.map(predict);
          })
        );
      const values = probabilities.get(key)!;
      rows.forEach((row, i) => {
        row[candidate.id] = Number(values[i] >= (candidate.threshold ?? spec.threshold));
      });
    },
    notify
  );
  return rankingFiles(ranking, rows);
}

export function rankingFiles(ranking: Ranking, rows: ValidationRow[]) {
  const ids = ranking.results.map(r => r.id);
  const columns = ['id', 'y', 'fold', ...ids];
  if (ranking.programs) columns.push(...ids.map(id => 'p_' + id));
  if (ranking.groupCheck && !ranking.groupCheck.unavailable) columns.push('groupFold', 'groupPrediction');
  return {
    'candidates.json': json(ranking),
    'cv-results.csv': resultsCSV(ranking.results),
    'oof.csv': csv(
      columns,
      rows.map(r => columns.map(key => r[key]))
    )
  };
}

export function selectedCandidate(candidates: Assessed[], id: string) {
  const chosen = candidates.find(c => c.id === id);
  if (!chosen) throw Error('選択した候補がありません。');
  return chosen;
}

export function predict(data: PredictionData, rounds: number, ranking: Ranking) {
  const {labeled, unlabeled} = data;
  const {holdout, folds} = partition(data);
  const dev = folds.flat();
  const chosen = selectedCandidate(ranking.results, ranking.best);
  const scores = holdout.map(fit(chosen, dev, data));
  const values = unlabeled.map(fit(chosen, labeled, data));
  return predictionFiles(data, rounds, ranking, dev, holdout, scores, values);
}

// Both training paths keep the final evaluation independent of model selection.
export function predictionFiles(
  data: PredictionData,
  rounds: number,
  ranking: Ranking,
  dev: Labeled[],
  holdout: Labeled[],
  scores: number[],
  values: number[]
) {
  const {spec, unlabeled} = data;
  const chosen = selectedCandidate(ranking.results, ranking.best);
  const classify = (p: number) => Number(p >= (chosen.threshold ?? spec.threshold));
  const baseline = Number(dev.filter(r => r.y).length / dev.length >= spec.threshold);
  const validation = holdout.map(({id, y}, i) => ({id, y, predicted: classify(scores[i]), baseline}));
  const predictions = unlabeled.map((row, i) => [row.id, classify(values[i]), values[i]]);
  const positive = predictions.filter(r => r[1] === 1).length;
  const metrics: PredictionMetrics = {
    ...spec,
    development: dev.length,
    rounds,
    selected: chosen.id,
    model: chosen.name,
    ...(ranking.search
      ? {search: ranking.search, initialThreshold: spec.threshold, threshold: chosen.threshold ?? spec.threshold}
      : {}),
    candidates: ranking.results,
    validation: score(validation),
    baseline: score(validation.map(r => ({y: r.y, predicted: r.baseline}))),
    predictions: {positive, negative: predictions.length - positive, count: predictions.length}
  };
  if (ranking.groupCheck) metrics.groupCheck = ranking.groupCheck;
  if (spec.metricGoal) metrics.objective = goalResult(spec.metricGoal, chosen, metrics.validation);
  return {
    'metrics.json': json(metrics),
    'validation.csv': csv(
      [spec.id, 'actual', 'predicted', 'baseline'],
      validation.map(r => [r.id, r.y, r.predicted, r.baseline])
    ),
    'submission.csv': csv(
      [spec.id, spec.target],
      predictions.map(([id, y]) => [id, y])
    ),
    'predictions.csv': csv([spec.id, spec.target, 'probability1'], predictions)
  };
}
