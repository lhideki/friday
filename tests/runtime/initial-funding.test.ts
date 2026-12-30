import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import type {Provider} from '../../src/contracts/index.ts';
import {estimateWork, fundingOutlook} from '../../src/agents/manager.ts';
import {readyBatch} from '../../src/fleet/scaling.ts';
import {assessPlan} from '../../src/planning/estimation.ts';
import {createRun} from '../../src/runtime/state.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {counter} from '../fixtures/artifact-fixture.ts';
import {syntheticModels} from '../fixtures/synthetic-models.ts';

function fixture(t: TestContext) {
  syntheticModels(t, 'reasoning', 'plain');
  const calls: {task: string; model: string; effort?: string | null}[] = [];
  const provider: Provider = {
    catalog: {
      source: 'fixture',
      live: true,
      models: [
        {id: 'plain', quality: 3, input: 1, output: 2, efforts: ['none']},
        {id: 'reasoning', quality: 3, input: 5, output: 10, efforts: ['low']}
      ]
    },
    complete: async req => {
      assert.ok(req.task);
      calls.push({task: req.task, model: req.model, effort: req.effort});
      return {text: JSON.stringify((counter as Record<string, object>)[req.task]), input: 100, output: 30};
    }
  };
  const runtime = new Runtime({
    dir: ':memory:',
    provider,
    runner: async () => [{name: '確認', target: 'T3', ok: true}]
  });
  t.after(() => runtime.close());
  const run = async (strategy: string, budget: number, iterations?: number) => {
    const input = {
      mission: 'タスク管理ツールを作成。追加の査読は不要です。',
      strategy,
      budget,
      iterations,
      fault: false
    };
    const plan = runtime.preview(input);
    const state = await runtime.wait(runtime.start(input));
    const {events} = runtime.read(state.id);
    assert.ok(events.every(e => e.total + e.reserved <= budget));
    assert.equal(state.reserved, 0);
    return {calls, events, state, plan};
  };
  return run;
}

for (const [strategy, budget] of [
  ['single', 119000],
  ['hierarchical', 133000]
] as const) {
  test(strategy + ' で各回の予約と修正余力が収まる場合は計画時の推論を維持します', async t => {
    const {calls, events, state, plan} = await fixture(t)(strategy, budget);
    assert.equal(plan.tasks[0].model, 'reasoning');
    assert.ok(plan.budgetEstimate && plan.budgetEstimate.initial > budget);
    assert.equal(state.status, 'completed');
    assert.equal(state.iteration, 1);
    assert.equal(calls.length, 4);
    assert.deepEqual(calls[0], {task: 'T1', model: 'reasoning', effort: 'low'});
    assert.equal(calls.filter(c => c.model === 'reasoning').length, 1);
    const decision = events.find(e => e.intervention?.action === 'watch')?.intervention;
    assert.ok(decision?.outlook);
    assert.ok(decision.before.peak > budget && decision.before.forecast <= budget);
    assert.equal(decision.outlook.retry, plan.budgetEstimate.retry);
    assert.ok(decision.outlook.retry > 0 && decision.outlook.peak + decision.outlook.retry <= budget);
    const dry = assessPlan(plan, []);
    assert.equal(decision.outlook.peak, dry.peak);
    assert.equal(decision.outlook.batches, dry.batches);
    assert.ok(decision.outlook.batches >= 3);
    assert.ok(!events.some(e => e.type === 'model_change'));
    assert.equal(state.cost, 1280);
  });
}
test('修正余力まで含めると不足する場合は再配分し、再試行しない条件はその分を初手に戻します', async t => {
  const run = fixture(t);
  const low = await run('single', 83000);
  assert.equal(low.calls[0].model, 'plain');
  assert.ok(low.events.some(e => e.intervention?.action === 'reassign'));
  const offset = low.calls.length;
  const one = await run('single', 83000, 1);
  assert.equal(one.calls[offset].model, 'reasoning');
  assert.equal(one.events.find(e => e.intervention?.action === 'watch')?.intervention?.outlook?.retry, 0);
  assert.equal(one.state.status, 'completed');
});

test('精算前は進行中の予約と監査分を残し、精算後は未使用額だけを戻します', async t => {
  const {plan} = await fixture(t)('hierarchical', 133000);
  const s = createRun(plan, 'test', 0);
  s.done = ['T1'];
  s.running = ['T2'];
  s.reserved = 8000;
  const pending = plan.tasks.slice(2);
  const quote = estimateWork(s, plan, pending);
  const next = readyBatch(s);
  assert.deepEqual(
    next.map(t => t.id),
    ['T3']
  );
  const original = structuredClone(s);
  const inFlight = fundingOutlook(s, quote, next, 1000);
  assert.ok(inFlight);
  assert.deepEqual(s, original);
  assert.equal(fundingOutlook(s, quote, [], 1000), undefined);
  assert.equal(fundingOutlook(s, quote, [...next, ...next], 1000), undefined);
  const settled = {...s, done: ['T1', 'T2'], running: [], reserved: 0, cost: 500};
  const after = fundingOutlook(settled, quote, next, 1000);
  assert.ok(after);
  assert.equal(inFlight.peak - after.peak, 7500);
  assert.equal(fundingOutlook(settled, quote, next, 0)?.peak, after.peak - 1000);
  assert.equal(fundingOutlook({...settled, iteration: 2}, quote, next, 0)?.retry, 0);
});
