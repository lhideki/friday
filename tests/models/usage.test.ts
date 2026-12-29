import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';

test('言語処理と Web 検索の料金計算はモデルの選択・ワークフロー定義を読み込みません', async t => {
  const loaded = new Set<string>();
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context);
      loaded.add(resolved.url);
      return resolved;
    }
  });
  t.after(() => hooks.deregister());
  await import('../../src/models/language.ts');
  await import('../../src/tools/web-search.ts');
  for (const path of ['models/selection.ts', 'workflows/workflow-schema.ts']) {
    assert.equal(loaded.has(new URL('../../src/' + path, import.meta.url).href), false, path);
  }
});

test('従来の入口と同じ関数で検索付き生成と判定を別々に精算し、不明な使用量を拒否します', async () => {
  const {metered, price} = await import('../../src/models/usage.ts');
  const selection = await import('../../src/models/selection.ts');
  assert.equal(selection.price, price);
  assert.equal(selection.metered, metered);
  const model = {id: 'synthetic', quality: 1, input: 1, cached: 0.5, write: 2, output: 4};
  const task = {webSearch: true, toolCost: 10000};
  const tokens = {input: 10, output: 3, cached: 2, write: 1};
  const webActions = {search: 2, open_page: 0, find_in_page: 0, unknown: 0, incomplete: 0};
  const reply = {...tokens, reasoningTokens: 2, searchCalls: 2, webActions};
  assert.deepEqual(metered(model, {api: 'responses'}, task, reply, 15), {
    ...reply,
    latencyMs: 15,
    toolCost: 20000,
    cost: 20022
  });
  assert.deepEqual(metered(model, {api: 'decisions'}, task, reply, 9), {
    ...tokens,
    latencyMs: 9,
    toolCost: 0,
    cost: 10
  });
  assert.throws(() => metered(model, {api: 'responses'}, task, tokens, 10), /検索の使用量不明/);
  assert.throws(() => metered(model, {api: 'decisions'}, task, {...tokens, cached: 10}, 10), /使用量不明/);
});
