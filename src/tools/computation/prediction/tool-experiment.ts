import type {
  Assessed,
  Attempt,
  EventDetail,
  Example,
  Labeled,
  PredictionData,
  PredictionSpec,
  Program,
  Propose,
  Ranking,
  Search,
  Split,
  ToolProposal,
  ToolRecord,
  Trial,
  ValidationRow
} from '../../../contracts/index.ts';
import {checksum} from '../../digest.ts';
import {failure, isToolError, runShell, toolProgram} from '../../shell/sandbox.ts';
import {randomSource} from './classifier.ts';
import {meetsGoal} from './data.ts';
import {assessment, partition, predictionFiles, rankingFiles, score, selectedCandidate} from './experiment.ts';
import {groupedValidation, groupScores} from './group-validation.ts';

interface GeneratedRanking extends Ranking {
  programs: Program[];
  search: Search & {stopCode: string; attempts: number; initial: number; thresholds: number};
}

// Train/validation membership stays fixed. Stratification creates runs of
// identical labels, so never reveal that row order to a generated command.
function shuffled<T>(rows: T[], random: () => number) {
  const copy = rows.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

async function probabilities(
  program: Program,
  data: PredictionData,
  splits: Split[],
  signal: AbortSignal,
  timeout: number,
  checkRepeat = false
) {
  const random = randomSource(data.spec.seed + 1907);
  const mapping = data.spec.fields;
  if (!mapping) throw failure('input');
  const features = (r: Example) => Object.fromEntries(data.features.map((key, i) => [mapping[i].key, r.fields[key]]));
  const positions = splits.map(({query}) =>
    shuffled(
      query.map((_, i) => i),
      random
    )
  );
  const inputs = splits.map(({train, query}, k) => ({
    train: shuffled(train, random).map(r => ({x: features(r), y: r.y})),
    query: positions[k].map(i => features(query[i]))
  }));
  if (checkRepeat) inputs.push(inputs[0]);
  const replies = await runShell(program, inputs, signal, timeout);
  if (checkRepeat && JSON.stringify(replies.pop()) !== JSON.stringify(replies[0])) throw failure('unstable');
  return replies.map((values, k) => {
    if (
      !Array.isArray(values) ||
      values.length !== positions[k].length ||
      !values.every(p => Number.isFinite(p) && p >= 0 && p <= 1)
    )
      throw failure('probabilities');
    const ordered: number[] = [];
    positions[k].forEach((index, i) => {
      ordered[index] = values[i];
    });
    return ordered;
  });
}

const cutoffs = [0.5, ...Array.from({length: 35}, (_, i) => [(49 - i) / 100, (51 + i) / 100]).flat()];
const reasons: Record<string, string> = {
  target: '開発用データの全分割で目標を満たしたため、最終評価に進みます。',
  maximum: '開発用データで評価指標の上限に達しました。',
  budget: '最終評価、監査、報告に必要な額を確保すると、次の提案の予約額を満たせません。',
  time: '最終評価と報告の時間を確保するため、学習条件の追加を終了しました。',
  limit: '指定された試行上限に達しました。',
  legacy: '現在の生成候補にないモデルのため、追加の提案を見送り、確認済みの結果を使います。',
  plateau: '異なる案を続けて試しても改善が見られませんでした。',
  pause: '一時停止または追加指示を受けて新しい提案を見送りました。',
  invalid: '有効な新しい処理を続けて取得できなかったため、検証済みの結果を維持しました。'
};

// Score only the newly accepted output. Replay below reconstructs every
// threshold and tie from the saved probabilities, independently of latency.
function assessProgram(spec: PredictionSpec, rows: ValidationRow[], program: Program, round: number, best?: Assessed) {
  const metric = spec.metric;
  let initial: number | undefined;
  const id = 'trial' + round;
  const values = rows.map(row => Number(row['p_' + id]));
  let threshold = 0.5,
    highest = -1;
  const predictions = rows.map(r => ({y: r.y, predicted: 0}));
  for (const cutoff of cutoffs) {
    for (let j = 0; j < rows.length; j++) predictions[j].predicted = Number(values[j] >= cutoff);
    const value = score(predictions)[metric];
    initial ??= value;
    if (value > highest) {
      highest = value;
      threshold = cutoff;
    }
  }
  rows.forEach((r, j) => {
    r[id] = Number(values[j] >= threshold);
  });
  const candidate = assessment(spec, rows, {
    id,
    name: program.name,
    method: 'generated',
    round,
    hash: program.hash,
    threshold,
    adaptive: true
  });
  if (initial === undefined) throw failure('invalid');
  const before = best?.[metric] ?? initial;
  const trial: Trial = {
    id,
    reason: program.hypothesis,
    name: program.name,
    hash: program.hash,
    metric,
    before,
    value: highest,
    threshold,
    accepted: highest > before
  };
  return {current: candidate, trial, leader: !best || highest > best[metric] ? candidate : best};
}

function ranking(spec: PredictionSpec, rows: ValidationRow[], tools: Program[]) {
  const results: Assessed[] = [],
    trials: Trial[] = [];
  let best: Assessed | undefined;
  for (const [i, program] of tools.entries()) {
    const {current, trial, leader} = assessProgram(spec, rows, program, i + 1, best);
    results.push(current);
    trials.push(trial);
    best = leader;
  }
  if (!best) throw failure('invalid');
  return {
    results,
    best: best.id,
    search: {initial: trials[0].before, trials, thresholds: cutoffs.length * tools.length}
  };
}

function finalize(
  spec: PredictionSpec,
  rows: ValidationRow[],
  programs: Program[],
  stopCode: string,
  attempts: number
): GeneratedRanking {
  const result = ranking(spec, rows, programs);
  if (
    !Object.hasOwn(reasons, stopCode) ||
    !Number.isSafeInteger(attempts) ||
    attempts < programs.length ||
    !spec.toolAttempts ||
    attempts > spec.toolAttempts ||
    new Set(programs.map(p => p.hash)).size !== programs.length
  )
    throw Error('試行履歴を確認できません。');
  return {...result, search: {...result.search, stopCode, stop: reasons[stopCode], attempts}, programs};
}

export function replayGenerated(data: PredictionData, rows: ValidationRow[], saved: Ranking) {
  if (!saved.programs || !saved.search?.stopCode || !saved.search.attempts) throw failure('invalid');
  const programs: Program[] = saved.programs.map(({name, hypothesis, command}) =>
    toolProgram({name, hypothesis, command})
  );
  const result = finalize(data.spec, rows, programs, saved.search.stopCode, saved.search.attempts);
  const groups = groupedValidation(partition(data).folds.flat(), data.features, data.spec.folds);
  if (groups) {
    if (saved.groupCheck?.unavailable) result.groupCheck = {unavailable: true};
    else result.groupCheck = groupScores(groups, rows);
  }
  return result;
}

const splitFolds = (folds: Labeled[][]) =>
  folds.map((query, i) => ({train: folds.filter((_, j) => j !== i).flat(), query}));

export async function comparePrograms(
  data: PredictionData,
  program: ToolProposal | undefined,
  signal: AbortSignal,
  record: ToolRecord,
  propose: Propose
) {
  const {spec} = data;
  if (!spec.toolAttempts) throw failure('input');
  const {folds} = partition(data);
  const splits = splitFolds(folds);
  const rows: ValidationRow[] = folds.flatMap((fold, i) => fold.map(({id, y}) => ({id, y, fold: i + 1})));
  const programs: Program[] = [],
    seen = new Set(),
    outputs = new Set(),
    history: Attempt[] = [];
  let stopCode: string | undefined,
    timing: EventDetail['timing'],
    attempts = 0,
    failed = 0,
    stale = 0,
    best: Assessed | undefined;
  let batch: {workerTask?: string; program?: ToolProposal}[] = [{program}];
  let batches = 0;
  while (!stopCode) {
    signal.throwIfAborted();
    batches++;
    if (!batch.length || attempts + batch.length > spec.toolAttempts) throw failure('invalid');
    // All peers work from the same development folds. Join in proposal
    // order so response latency cannot decide the winner of a tie.
    const tested = await Promise.allSettled(
      batch.map(async ({program}) => {
        if (!program || program.rejected !== undefined) throw failure(program?.rejected ?? 'format');
        if (seen.has(program.hash)) throw failure('duplicate');
        seen.add(program.hash);
        const values = (await probabilities(program, data, splits, signal, 18000, true)).flat();
        return {program, values};
      })
    );
    signal.throwIfAborted();
    const previousCount = programs.length;
    for (const [i, attempt] of tested.entries()) {
      const {workerTask} = batch[i];
      attempts++;
      try {
        if (attempt.status === 'rejected') throw attempt.reason;
        const {program, values} = attempt.value;
        const signature = checksum(JSON.stringify(values));
        if (outputs.has(signature)) throw failure('unchanged');
        outputs.add(signature);
        programs.push(program);
        const id = 'trial' + programs.length;
        rows.forEach((r, i) => {
          r['p_' + id] = values[i];
        });
        const {current, trial, leader} = assessProgram(spec, rows, program, programs.length, best);
        best = leader;
        history.push({
          name: program.name,
          value: trial.value,
          threshold: trial.threshold,
          fp: current.fp,
          fn: current.fn
        });
        record({trial, workerTask});
        stale = trial.accepted ? 0 : stale + 1;
      } catch (error) {
        if (!isToolError(error)) throw error;
        history.push({name: batch[i].program?.name, problem: error.toolError});
        record({problem: error.toolError, attempt: attempts, workerTask});
      }
    }
    // A mixed batch can contain useful evidence even when the last
    // several programs were duplicates. Repair an empty batch serially.
    failed = programs.length > previousCount ? 0 : failed + batch.length;
    if (best?.[spec.metric] === 1) stopCode = 'maximum';
    else if (
      best &&
      spec.metricGoal &&
      meetsGoal(spec.metricGoal, best[spec.metric]) &&
      best.folds.every(v => meetsGoal(spec.metricGoal!, v))
    )
      stopCode = 'target';
    else if (failed >= 4) stopCode = 'invalid';
    else if (data.stopOnPlateau && spec.searchPatience && stale >= spec.searchPatience) stopCode = 'plateau';
    else if (attempts >= spec.toolAttempts) stopCode = 'limit';
    if (stopCode) break;
    const reply = await propose({
      attempt: attempts + 1,
      batches,
      problem: failed ? history.at(-1)?.problem : undefined,
      metric: spec.metric,
      goal: spec.metricGoal,
      stale,
      history: history.slice(-5),
      best: best && {name: best.name, score: best[spec.metric], folds: best.folds, fp: best.fp, fn: best.fn}
    });
    if (reply.stop !== undefined) {
      stopCode = reply.stop;
      timing = reply.timing;
    } else batch = [{program: reply.program}, ...(reply.peers ?? [])];
  }
  if (!programs.length || !stopCode) throw failure(history.at(-1)?.problem ?? 'invalid');
  const result = finalize(spec, rows, programs, stopCode, attempts);
  const ids = result.results.map(c => c.id);
  record({stop: result.search.stop, stopCode, attempts, valid: programs.length, ...(timing ? {timing} : {})});
  const groups = groupedValidation(folds.flat(), data.features, spec.folds);
  if (groups) {
    try {
      const chosen = programs[ids.indexOf(result.best)];
      const winner = selectedCandidate(result.results, result.best);
      const values = await probabilities(chosen, data, splitFolds(groups.folds), signal, 18000);
      result.groupCheck = groupScores(groups, rows, values, winner.threshold);
    } catch (error) {
      if (!isToolError(error)) throw error;
      result.groupCheck = {unavailable: true};
    }
  }
  return rankingFiles(result, rows);
}

export async function predictProgram(data: PredictionData, rounds: number, ranking: Ranking, signal: AbortSignal) {
  const {labeled, unlabeled} = data;
  const {holdout, folds} = partition(data);
  const dev = folds.flat();
  const selected = ranking.results.findIndex(c => c.id === ranking.best);
  const chosen = ranking.results[selected],
    program = ranking.programs?.[selected];
  if (!chosen || !program) throw failure('mismatch');
  if (program.hash !== chosen.hash) throw failure('mismatch');
  // No trial may be requested after this point. The final refit has a
  // different, fresh shell and no access to the prior validation result.
  const [validationProbabilities, values] = await probabilities(
    program,
    data,
    [
      {train: dev, query: holdout},
      {train: labeled, query: unlabeled}
    ],
    signal,
    18000
  );
  return predictionFiles(data, rounds, ranking, dev, holdout, validationProbabilities, values);
}
