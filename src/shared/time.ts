import type {Assessment} from '../contracts/index.ts';

export const maxSeconds = 24 * 60 * 60;
export const difficultyLevels = ['routine', 'standard', 'complex', 'advanced'] as const;
const minimumMinutes = {routine: 30, standard: 60, complex: 120, advanced: 240};
const labels = {routine: '軽い', standard: '標準', complex: '複雑', advanced: '高度'};

// Only the estimate is supplied by an LLM. The scheduler uses an integer
// ceiling, never an unconstrained duration from a provider response.
export function timeEstimate(difficulty: unknown, minutes: unknown, reason: string): Assessment['time'] {
  const level = difficultyLevels.find(d => d === difficulty);
  if (
    !level ||
    typeof minutes !== 'number' ||
    !Number.isSafeInteger(minutes) ||
    minutes < 1 ||
    minutes > 720 ||
    !reason ||
    /https?:\/\//i.test(reason)
  )
    return;
  const padded = 15 * Math.ceil((2 * minutes) / 15);
  return {
    difficulty: level,
    minutes,
    seconds: Math.min(maxSeconds, 60 * Math.max(minimumMinutes[level], padded)),
    reason
  };
}

export function describeTime(time: NonNullable<Assessment['time']>) {
  return (
    '難易度 ' +
    labels[time.difficulty] +
    ' ／ 所要時間の見込み ' +
    time.minutes +
    ' 分 ／ 余裕を含む推奨上限 ' +
    time.seconds / 60 +
    ' 分。' +
    time.reason
  );
}
