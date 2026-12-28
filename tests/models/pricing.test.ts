import assert from 'node:assert/strict';
import test from 'node:test';
import {price} from '../../src/models/selection.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {decisionResponse, fakeProvider} from '../fixtures/research-fixture.ts';

test('単価の小数誤差で余分な1マイクロドルを加えず、合計の端数だけを切り上げます', () => {
  const model = {input: 0.2, cached: 0.02, write: 0.25, output: 1.2};
  // 196 × 0.2 + 1280 × 0.02 + 21 × 1.2 = 90 exactly.
  assert.equal(price(model, {input: 1476, cached: 1280, output: 21}), 90);
  assert.equal(price(model, {input: 60, cached: 35, write: 2, output: 1}), 7);
  assert.equal(price(model, {input: 60, cached: 34, write: 2, output: 1}), 8);
  assert.equal(price(model, {input: 60, cached: 36, write: 2, output: 1}), 7);
  assert.equal(price({input: 1.0000001, output: 0}, {input: 1, output: 0}), 2);
  assert.equal(price({input: 1, output: 1}, {input: 1.2, output: 0.1}), 2);
});

test('判定の通常入力とキャッシュを十進単価で精算し、検索料とは別に監査・実績に反映します', async t => {
  const {provider} = await fakeProvider(undefined, {}, () => ({
    ...decisionResponse(),
    usage: {input_tokens: 151, output_tokens: 0, input_tokens_details: {cached_tokens: 90}}
  }));
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const s = await r.wait(r.start({mission: 'Web 検索で調査', budget: 1000000, iterations: 1}));
  assert.equal(s.status, 'completed');
  const usage = r.read(s.id).events.filter(e => e.type === 'usage');
  assert.equal(usage.length, 2);
  // 61 × 0.1 + 90 × 0.01 = 7 exactly.
  assert.equal(usage[0].api, 'decisions');
  assert.equal(usage[0].cost, 7);
  assert.equal(usage[1].toolCost, 10000);
  assert.equal(s.cost, 7 + usage[1].cost!);
  assert.equal(s.reserved, 0);
  assert.equal(s.report?.observer.spent, s.cost);
  assert.equal(s.byApi?.decisions.cost, 7);
  assert.equal(r.observations.history(provider.catalog).find(h => h.api === 'decisions')?.cost, 7);
});
