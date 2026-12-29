import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempDisposableSync, readdirSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test from 'node:test';
import {comparisonCosts, runSummary, summarizeComparison, trialConditions} from '../../src/cli/compare.ts';
import type {Snapshot} from '../../src/contracts/index.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {initialEstimate} from '../../src/shared/metrics.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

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
  const summary = JSON.parse(readFileSync(join(folder, files[0]), 'utf8'));
  const {scope, results, report} = summary;
  assert.deepEqual(Object.keys(summary), ['mission', 'live', 'scope', 'report', 'results']);
  assert.equal(summary.mission, 'Web 検索で調査');
  assert.equal(summary.live, false);
  assert.equal(files[0], 'compare-' + results[0].id + '.json');
  assert.deepEqual(
    results.map((r: {mode: string}) => r.mode),
    ['single', 'single', 'uniform', 'uniform', 'fleet', 'fleet']
  );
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
    assert.equal(row.id, state.id);
    assert.equal(row.status, state.status);
    assert.equal(row.checks, state.reports.filter(r => r.ok).length);
    assert.equal(row.total, state.reports.length);
    assert.equal(row.ms, state.ms);
    assert.equal(row.retries, events.filter(e => e.type === 'retry' && e.phase !== 'enhancement').length);
    assert.equal(row.improvements, events.filter(e => e.quality?.accepted).length);
    assert.equal(row.tokens, state.input + state.output);
    assert.equal('cost' in row || 'toolCost' in row, false);
    assert.equal(row.strategy, state.plan.resolved);
    assert.equal(row.execution, 'mock');
    assert.equal(row.recipe.searches, state.plan.searches);
    assert.equal(row.recipe.delivery, 'research');
    assert.deepEqual(row.recipe.reporter, {contract: null, authored: false});
    assert.equal(row.recipe.usage.length, usage.filter(e => e.model !== 'code').length);

    assert.equal(row.estimatedUSD, state.cost / 1e6);
    assert.equal(row.inferenceUSD, (state.cost - tools) / 1e6);
    assert.equal(row.toolUSD, tools / 1e6);
    assert.equal(row.unsettled, 0);
  }
  for (const group of report) {
    const [first, second] = results.filter((r: {mode: string}) => r.mode === group.mode);
    assert.equal(group.avgMs, (first.ms + second.ms) / 2);
    assert.equal(group.retries, first.retries + second.retries);
    assert.equal(group.strategy, group.mode === 'single' ? 'single' : 'hierarchical');
    assert.equal(group.execution, 'mock');
    assert.equal(group.status, 'completed');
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

test('compare は割当方式と実際の戦略を分け、本文を作らない実行を成果の達成と区別します', t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'friday-compare-solo-'));
  t.after(() => dir.remove());
  const stdout = execFileSync(
    process.execPath,
    [resolve('src/cli/cli.ts'), 'compare', '--mock', '簡単な案内を作ってください。'],
    {
      cwd: dir.path,
      env: {},
      encoding: 'utf8'
    }
  );
  const folder = join(dir.path, 'output');
  const files = readdirSync(folder).filter(name => name.startsWith('compare-'));
  assert.equal(files.length, 1);
  const {scope, results, report} = JSON.parse(readFileSync(join(folder, files[0]), 'utf8'));
  assert.match(stdout, /strategy/);
  assert.match(stdout, /preview/);
  assert.match(stdout, /すべて同じ編成/);
  assert.match(stdout, /成果物を生成しません/);
  assert.match(scope, /完了率/);
  assert.match(scope, /品質/);
  assert.deepEqual(
    report.map((group: {mode: string}) => group.mode),
    ['single', 'uniform', 'fleet']
  );
  for (const group of report) {
    assert.equal(group.strategy, 'single');
    assert.equal(group.execution, 'preview');
    assert.equal(group.runs, 2);
    assert.equal(group.successRate, 1);
  }
  assert.equal(results.length, 6);
  for (const row of results) {
    const {state, events}: Snapshot = JSON.parse(readFileSync(join(folder, row.id, 'audit.json'), 'utf8'));
    const {plan} = state;
    assert.equal(row.strategy, plan.resolved);
    assert.equal(row.strategy, 'single');
    assert.equal(plan.delivery.previewOnly, true);
    assert.equal(row.execution, 'preview');
    assert.equal(row.recipe.requestedStrategy, 'auto');
    assert.equal(row.recipe.suggestedStrategy, plan.suggestedStrategy);
    assert.equal(row.recipe.fault, true);
    assert.equal(row.recipe.decisions, plan.config.decisions);
    assert.equal(row.recipe.allowJoins, false);
    assert.deepEqual(row.recipe.category, plan.category);
    assert.equal(row.recipe.delivery, plan.delivery.kind);
    assert.equal(row.recipe.taxonomyVersion, plan.taxonomyVersion);
    assert.equal(row.recipe.catalogVersion, plan.catalog.version);
    assert.equal(row.recipe.budgetUSD, plan.config.budget / 1e6);
    assert.equal(row.recipe.seconds, plan.config.seconds);
    assert.equal(row.recipe.iterations, plan.config.iterations);
    const actual = events.filter(e => e.type === 'usage' && e.model !== 'code');
    assert.equal(row.recipe.usage.length, actual.length);
    assert.ok(actual.some(e => e.iteration === 2));
    for (const [i, e] of actual.entries()) {
      assert.deepEqual(row.recipe.usage[i], {
        seq: e.seq,
        rev: e.rev,
        iteration: e.iteration,
        task: e.task ?? null,
        instance: e.instance ?? null,
        purpose: e.purpose ?? null,
        api: e.api ?? null,
        system: e.system ?? null,
        model: e.model ?? null,
        effort: e.effort ?? null
      });
    }
  }
});

test('実行条件ではローカル計算と制作の模擬実行を分け、予算停止時に未実施の生成を数えません', async t => {
  const r = new Runtime({dir: ':memory:', pace: 0});
  t.after(() => r.close());
  const local = await r.wait(
    r.start({mission: '文章の文字数と頻出語を調べてください。\n原文：sample sample text', budget: 0})
  );
  assert.equal(local.status, 'completed');
  const calc = trialConditions(r.read(local.id));
  assert.equal(calc.execution, 'local');
  assert.equal(calc.recipe.catalogVersion, null);
  assert.deepEqual(calc.recipe.usage, []);
  assert.ok(!JSON.stringify(calc).includes('sample'));
  const simulation = await r.wait(
    r.start({mission: 'カウンターアプリを作ってください。', budget: 50000, iterations: 3})
  );
  assert.equal(simulation.status, 'completed');
  assert.equal(trialConditions(r.read(simulation.id)).execution, 'simulation');

  const {provider, chats, decisions} = await fakeProvider();
  const limited = new Runtime({dir: ':memory:', provider, pace: 0});
  t.after(() => limited.close());
  const s = await limited.wait(
    limited.start({mission: '簡単な案内を作ってください。', budget: 30000, languageRoles: true, iterations: 1})
  );
  assert.equal(s.status, 'limit');
  assert.equal(chats.length, 0);
  assert.ok(decisions.length > 0);
  const {recipe, execution} = trialConditions(limited.read(s.id));
  assert.equal(execution, 'live');
  assert.equal(recipe.budgetUSD, 0.03);
  assert.equal(recipe.usage.length, decisions.length);
  assert.ok(recipe.usage.every(u => u.purpose === 'decision'));
});

test('比較で Reporter の執筆契約と、実際に採用された報告書を区別します', async t => {
  const report = JSON.stringify({
    title: '調査結果',
    summary: '確認できた内容です。',
    sections: [{kind: 'text', heading: '資料', body: '公開資料の内容を確認しました。', sources: ['research-1']}]
  });
  for (const [budget, document, contract, authored] of [
    [500000, report, 'checkpoint', false],
    [1000000, report, 'document', true],
    [1000000, '', 'document', false]
  ] as const) {
    const {provider, chats} = await fakeProvider(undefined, {REPORTER: {note: '確認しました。', document}});
    const r = new Runtime({dir: ':memory:', pace: 0, provider});
    t.after(() => r.close());
    const s = await r.wait(
      r.start({mission: 'Web 検索で調査', budget, mode: 'single', iterations: 1, languageRoles: true})
    );
    assert.equal(s.status, 'completed');
    const call = chats.find(c => c.task === 'REPORTER');
    assert.ok(call);
    assert.equal(!!call.schema.properties.document, contract === 'document');
    const {recipe} = trialConditions(r.read(s.id));
    assert.deepEqual(recipe.reporter, {contract, authored});
    assert.ok(!JSON.stringify(recipe).includes('公開資料の内容'));
  }
});

test('比較は初回推定に使った候補実績の有無を残し、精算額や次の割当と混同しません', async t => {
  const {provider} = await fakeProvider();
  const r = new Runtime({dir: ':memory:', provider, pace: 0});
  t.after(() => r.close());
  const input = {mission: 'Web 検索で調査', mode: 'single', iterations: 1, languageRoles: true};
  for (const [budget, observed] of [
    [1000000, false],
    [30000, true]
  ] as const) {
    const options = {...input, budget};
    const preview = r.preview(options);
    const s = await r.wait(r.start(options));
    const audit = r.read(s.id);
    const {recipe} = trialConditions(audit);
    assert.deepEqual(recipe.initial, {
      strategy: preview.resolved,
      estimateUSD: initialEstimate(preview) / 1e6,
      hasRankingSamples: observed
    });
    assert.notEqual(recipe.initial?.estimateUSD, s.cost / 1e6);
    assert.equal(s.status, observed ? 'limit' : 'completed');
    assert.equal(trialConditions({...audit, events: []}).recipe.initial, null);
  }
});

test('比較の集計は実行順を保ち、未完了分と未精算分の扱いを混同しません', async t => {
  const runtime = new Runtime({dir: ':memory:', pace: 0});
  t.after(() => runtime.close());
  const state = await runtime.wait(runtime.start({mission: 'Web 検索で調査', strategy: 'hierarchical', budget: 50000}));
  const snapshot = runtime.read(state.id);
  const trial = {
    id: 'first',
    mode: 'uniform',
    ...trialConditions(snapshot),
    ...runSummary(snapshot),
    status: 'completed',
    cost: 12000,
    toolCost: 10000,
    unsettled: 0,
    retries: 1,
    ms: 10
  };
  const pending = {...trial, id: 'second', mode: 'fleet', unsettled: 999};
  const failed = {...trial, id: 'third', strategy: 'single', status: 'limit', cost: 4000, toolCost: 0, ms: 30};
  const {report, results, interpretation} = summarizeComparison([trial, pending, failed]);
  assert.deepEqual(
    report.map(r => r.mode),
    ['uniform', 'fleet']
  );
  assert.deepEqual(report[0], {
    mode: 'uniform',
    strategy: trial.strategy + ' / single',
    execution: trial.execution,
    status: 'completed / limit',
    runs: 2,
    passed: 1,
    successRate: 0.5,
    avgMs: 20,
    retries: 2,
    costPerSuccess: 0.016,
    inferencePerSuccess: 0.006,
    toolPerSuccess: 0.01
  });
  assert.equal(report[1].costPerSuccess, null);
  assert.equal(report[1].passed, 1);
  assert.equal(results[1].unsettled, 999);
  assert.deepEqual(
    results.map(r => r.id),
    ['first', 'second', 'third']
  );
  assert.doesNotMatch(interpretation, /すべて同じ編成/);
});
