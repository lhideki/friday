import {Bash} from 'just-bash';
import {parentPort, workerData} from 'node:worker_threads';

// The only filesystem is in memory. No mounts, host commands, network,
// custom bridges, credentials, or inherited shell configuration.
if (!parentPort) throw Error('Worker で実行してください。');
const {command, inputs, timeout}: {command: string; inputs: unknown[]; timeout: number} = workerData;
const deadline = Date.now() + timeout;
const results: unknown[] = [];
try {
  for (const input of inputs) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw Error('timeout');
    const bash = new Bash({
      env: {LANG: 'C.UTF-8'},
      cwd: '/work',
      files: {'/work/input.json': JSON.stringify(input)},
      javascript: true,
      python: true,
      executionLimitProfile: 'hardened',
      // This worker is disposable. Never freeze the dashboard's realm.
      defenseInDepth: {enabled: true, processLifetimeIntrinsicHardening: true},
      executionLimits: {
        maxExecutionTimeMs: remaining,
        maxPythonTimeoutMs: remaining,
        maxJsTimeoutMs: remaining,
        maxSqliteTimeoutMs: remaining,
        maxSourceBytes: 32768,
        maxFileSystemBytes: 24 * 1024 * 1024,
        maxInputBytes: 12 * 1024 * 1024,
        maxOutputSize: 1024 * 1024,
        maxCommandCount: 512,
        maxLoopIterations: 10000,
        maxArchiveBytes: 8 * 1024 * 1024,
        maxDatabaseBytes: 16 * 1024 * 1024
      }
    });
    const {exitCode, stdout, stderr} = await bash.exec(command);
    if (exitCode !== 0) {
      // Never copy untrusted stderr or an exception containing input data
      // to a remote model. Give it a bounded diagnostic instead.
      const code =
        exitCode === 124
          ? 'timeout'
          : exitCode === 127
            ? 'missing'
            : (stderr.match(
                /\b(SyntaxError|TypeError|ReferenceError|KeyError|NameError|ValueError|IndexError|ModuleNotFoundError|ImportError|ZeroDivisionError|AttributeError)\b/
              )?.[1] ?? 'execution');
      throw Error(code);
    }
    try {
      results.push(JSON.parse(stdout));
    } catch {
      throw Error('json');
    }
  }
  parentPort.postMessage({results});
} catch (error) {
  const code =
    error instanceof Error && /^(timeout|json|missing|[a-zA-Z]{2,22}Error)$/.test(error.message)
      ? error.message
      : 'execution';
  parentPort.postMessage({code});
}
