import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempDisposableSync, readdirSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test from 'node:test';
import {comparisonCosts} from '../../src/cli/compare.ts';
import type {Snapshot} from '../../src/contracts/index.ts';

test('compare の3構成・各2回で、検索料を含む総額と費用の内訳が各実行の監査に一致します', t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'friday-compare-'));
  t.after(() => dir.remove());
  const stdout = execFileSync(process.execPath, [resolve('src/cli/cli.ts'), 'compare', '--mock', 'Web 検索で調査'], {
    cwd: dir.path,
    env: {},
    encoding: 'utf8'
  });
  const folder = join(dir.path, 'output');
  const files = readdirSync(folder).filter(name => name.startsWith('compare-'));
  assert.equal(files.length, 1);
  const {scope, results, report} = JSON.parse(readFileSync(join(folder, files[0]), 'utf8'));
  assert.match(scope, /Web 検索/);
  assert.doesNotMatch(scope, /推論費のみ/);
  assert.match(stdout, /toolPerSuccess/);
  assert.equal(results.length, 6);
  assert.equal(report.length, 3);
  for (const row of results) {
    const {state, events}: Snapshot = JSON.parse(readFileSync(join(folder, row.id, 'audit.json'), 'utf8'));
    const usage = events.filter(e => e.type === 'usage');
    const tools = usage.reduce((n, e) => n + (e.toolCost ?? 0), 0);
    assert.ok(tools > 0);
    assert.equal(row.estimatedUSD, state.cost / 1e6);
    assert.equal(row.inferenceUSD, (state.cost - tools) / 1e6);
    assert.equal(row.toolUSD, tools / 1e6);
    assert.equal(row.unsettled, 0);
  }
  for (const group of report) {
    const first = results.find((r: {mode: string}) => r.mode === group.mode);
    assert.equal(group.passed, 2);
    assert.equal(group.costPerSuccess, first.estimatedUSD);
    assert.equal(group.inferencePerSuccess, first.inferenceUSD);
    assert.equal(group.toolPerSuccess, first.toolUSD);
  }
});

test('成功単価は失敗分も含め、未精算や成功なしの場合は内訳も未確定にします', () => {
  const ok = {status: 'completed', cost: 3000, toolCost: 0, unsettled: 0};
  const failed = {status: 'failed', cost: 11000, toolCost: 10000, unsettled: 0};
  assert.deepEqual(comparisonCosts([ok, failed]), {
    passed: 1,
    costPerSuccess: 0.014,
    inferencePerSuccess: 0.004,
    toolPerSuccess: 0.01
  });
  const missing = {costPerSuccess: null, inferencePerSuccess: null, toolPerSuccess: null};
  assert.deepEqual(comparisonCosts([failed]), {passed: 0, ...missing});
  assert.deepEqual(comparisonCosts([ok, {...failed, unsettled: 1}]), {passed: 1, ...missing});
  assert.equal(comparisonCosts([ok]).toolPerSuccess, 0);
});
