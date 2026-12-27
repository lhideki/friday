import {Worker} from 'node:worker_threads';
import type {Program} from '../../contracts/index.ts';
import {isRecord} from '../../shared/guards.ts';
import {checksum} from '../digest.ts';

export const shellDescription =
  '通信不可の仮想 Bash です。/work/input.json だけを読み、標準出力に JSON を1件返します。' +
  'jq、awk、sed、sort、python3(標準ライブラリ)、js-exec(QuickJS)が使えます。' +
  "複数行の処理は python3 - <<'PY' または js-exec ファイル名.js とヒアドキュメントで作成できます。" +
  '外部パッケージ、インストール、外部データ、ネットワーク、ホストのファイル、環境変数、時計、乱数への依存は禁止します。';

export function toolProgram(response: unknown): Program {
  if (
    !isRecord(response) ||
    Object.keys(response).length !== 3 ||
    typeof response.command !== 'string' ||
    !response.command.trim() ||
    Buffer.byteLength(response.command) > 32768 ||
    /[\0]/.test(response.command) ||
    !['name', 'hypothesis'].every(
      key =>
        typeof response[key] === 'string' &&
        response[key].trim() &&
        response[key].length <= (key === 'name' ? 72 : 220) &&
        !/[\u0000-\u001f]|https?:\/\//i.test(response[key])
    )
  )
    throw Error('生成したツールの形式を確認できません。');
  const command = response.command.replace(/\r\n/g, '\n').trim();
  const label = (s: string) => s.trim().replaceAll('<', '＜').replaceAll('>', '＞');
  return {
    name: label(String(response.name)),
    hypothesis: label(String(response.hypothesis)),
    command,
    hash: checksum(command)
  };
}

export function isToolError(error: unknown): error is Error & {toolError: string} {
  return error instanceof Error && 'toolError' in error && typeof error.toolError === 'string';
}

export const failure = (code: string) =>
  Object.assign(Error('隔離シェルで結果を確認できませんでした。'), {toolError: code});

// Keep the parent interruptible even if a command parser or guest hangs.
// A fresh shell for each invocation prevents data crossing validation folds.
export async function runShell(
  program: Program,
  inputs: unknown[],
  signal: AbortSignal,
  timeout = 15000
): Promise<unknown[]> {
  signal.throwIfAborted();
  if (
    !program?.command ||
    program.hash !== checksum(program.command) ||
    !Array.isArray(inputs) ||
    !inputs.length ||
    inputs.length > 8 ||
    Buffer.byteLength(JSON.stringify(inputs)) > 48 * 1024 * 1024
  )
    throw failure('input');
  const worker = new Worker(new URL('./worker.ts', import.meta.url), {
    workerData: {command: program.command, inputs, timeout},
    env: {},
    execArgv: [],
    stdout: true,
    stderr: true,
    resourceLimits: {maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 32, stackSizeMb: 4}
  });
  let timer: NodeJS.Timeout | undefined, abort: (() => void) | undefined;
  worker.stdout.resume();
  worker.stderr.resume();
  try {
    return await new Promise<unknown[]>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, {once: true});
      timer = setTimeout(() => reject(failure('timeout')), timeout + 500);
      worker.once('error', () => reject(failure('worker')));
      worker.once('exit', () => reject(failure('exit')));
      worker.once('message', ({results, code}) => {
        if (code || !Array.isArray(results) || results.length !== inputs.length) reject(failure(code ?? 'output'));
        else resolve(results);
      });
    });
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
    clearTimeout(timer);
    await worker.terminate();
  }
}
