import {isDeepStrictEqual} from 'node:util';
import type {Program, ToolRequest, ToolVerdict} from '../../contracts/index.ts';
import {runShell} from '../shell/sandbox.ts';

export type Examples = ToolRequest['examples'];

export function readVerdict(o: Record<string, unknown>): ToolVerdict {
  if (
    Object.keys(o).length !== 4 ||
    (o.verdict !== 'approve' && o.verdict !== 'reject') ||
    typeof o.note !== 'string' ||
    !o.note.trim() ||
    o.note.length > 280 ||
    typeof o.input !== 'string' ||
    typeof o.expected !== 'string' ||
    Buffer.byteLength(o.input + o.expected) > 2048
  )
    throw Error('検査回答の形式が不正です。');
  return {verdict: o.verdict, note: o.note.trim(), input: o.input, expected: o.expected};
}

export function regressionCases(previous: Examples, supplied: Examples, verdict: ToolVerdict) {
  if (verdict.verdict !== 'approve') return;
  try {
    const independent = {
      input: JSON.stringify(JSON.parse(verdict.input)),
      expected: JSON.stringify(JSON.parse(verdict.expected))
    };
    const combined: Examples = [];
    for (const pair of [...previous, ...supplied, independent]) {
      const duplicate = combined.find(sample => isDeepStrictEqual(JSON.parse(sample.input), JSON.parse(pair.input)));
      if (!duplicate) combined.push(pair);
      else if (
        !isDeepStrictEqual(JSON.parse(duplicate.expected), JSON.parse(pair.expected)) ||
        (pair === independent && supplied.some(s => isDeepStrictEqual(JSON.parse(s.input), JSON.parse(pair.input))))
      )
        return;
    }
    return combined;
  } catch {
    return;
  }
}

// Neither the maker nor a consumer can submit a passing verdict. A new
// version must still satisfy the previous contract, in a fresh VM each time.
export async function verifyTool(program: Program, examples: Examples, signal: AbortSignal) {
  const inputs = examples.map(pair => JSON.parse(pair.input));
  const expected = examples.map(pair => JSON.parse(pair.expected));
  if (examples.length < 2 || examples.length > 32) return false;
  try {
    for (let i = 0; i < inputs.length; i += 8) {
      const batch = inputs.slice(i, i + 8);
      const actual = await runShell(program, batch, signal, 5000);
      if (!isDeepStrictEqual(actual, expected.slice(i, i + batch.length))) return false;
      const replay = await runShell(program, batch.toReversed(), signal, 5000);
      if (!isDeepStrictEqual(replay, actual.toReversed())) return false;
    }
    return true;
  } catch {
    signal.throwIfAborted();
    return false;
  }
}
