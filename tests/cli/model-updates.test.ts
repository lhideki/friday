import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {prepareModelUpdate} from '../../src/cli/model-updates.ts';
import {readOpenAICatalog, type OpenAIConfig} from '../../src/models/catalog.ts';
import {standardPrices} from '../../src/models/official-models.ts';
import {loadProvider} from '../../src/models/provider.ts';
import {expectValue} from '../fixtures/assertions.ts';

// Deliberately reorder the columns. Fast, long context and 12h write rates
// must not leak into the short-context Standard catalog.
const pricing = [
  'Prices per 1M tokens.',
  '### Standard pricing data',
  '| Model | Short context output | Long context input | Short context 12h write | Short context cached input | Short context 30m write | Short context input |',
  '| --- | --- | --- | --- | --- | --- | --- |',
  '| demo-a | $12 | $9 | $7 | $0.125 | $2.5 | $2 |',
  '| demo-b (<272K context length) | $20 | $30 | - | $0.25 | - | $4 |',
  '',
  '| Model | Input | Output | Cached input |',
  '| --- | --- | --- | --- |',
  '| demo-c | $1.5 | $3 | $0.05 |',
  '### Fast pricing data',
  '| Model | Input | Output | Cached input |',
  '| --- | --- | --- | --- |',
  '| demo-c | $999 | $999 | $999 |'
].join('\n');

function details(id: string) {
  return [
    'Model ID: \x60' + id + '\x60',
    '## Model details',
    '- 400,000 context window',
    '- 128,000 max output tokens',
    '## Pricing'
  ].join('\n');
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'friday-models-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const path = join(dir, 'openai.json');
  const config: OpenAIConfig = {
    version: 'test-v1',
    reference: 'https://developers.openai.com/api/docs/models/',
    defaults: {
      context: 900000,
      outputLimit: 128000,
      effort: 'none',
      inputs: ['text'],
      outputs: ['text'],
      tools: false,
      structured: true
    },
    profiles: {demo: {quality: 2, maxEffort: 'medium', skills: ['writing']}},
    models: [
      {
        id: 'demo-a',
        profile: 'demo',
        input: 1,
        output: 5,
        cached: 0.1,
        write: 1.5,
        decisions: true,
        effort: 'low',
        outputLimit: 50000
      },
      {id: 'demo-c', profile: 'demo', input: 2, output: 4, cached: 0.1, webSearch: true}
    ]
  };
  const original = JSON.stringify(config);
  writeFileSync(path, original);
  const contents = () => readFileSync(path, 'utf8');
  const read = async (resource: string) => {
    if (resource === 'pricing.md') return pricing;
    assert.equal(resource, 'models/demo-a.md');
    return details('demo-a');
  };
  return {dir, path, config, original, contents, read};
}

test('短い入力の標準料金だけを列名で照合し、重複、欠落、異なる単位を拒否します', () => {
  const ids = new Set(['demo-a', 'demo-b', 'demo-c']);
  const actual = standardPrices(pricing, ids);
  assert.deepEqual(actual.get('demo-a'), {input: 2, output: 12, cached: 0.125, write: 2.5});
  assert.deepEqual(actual.get('demo-b'), {input: 4, output: 20, cached: 0.25});
  assert.deepEqual(actual.get('demo-c'), {input: 1.5, output: 3, cached: 0.05});
  for (const invalid of [
    pricing.replace('1M', '1K'),
    pricing.replace('Standard', 'Batch'),
    pricing.replace('demo-a', 'another'),
    pricing.replace('30m write', '12h write'),
    pricing.replace('$12 ', '$-12 '),
    pricing.replace('### Fast', '| demo-c | $2 | $3 | $0.05 |\n### Fast')
  ])
    assert.throws(() => standardPrices(invalid, ids), /単価|料金/);
});

test('差分の確認では保存せず、反映後は再実行しても版や未対象モデルが変わりません', async t => {
  const {path, config, original, contents, read} = fixture(t);
  const proposal = await prepareModelUpdate(['demo-a', 'unknown'], path, read);
  assert.equal(contents(), original);
  assert.equal(proposal.changes.length, 6);
  expectValue(proposal.save)();
  const next: OpenAIConfig = JSON.parse(contents());
  assert.notEqual(next.version, config.version);
  assert.deepEqual(next.defaults, config.defaults);
  assert.deepEqual(next.profiles, config.profiles);
  assert.equal(next.models.length, 2);
  assert.deepEqual(next.models[1], config.models[1]);
  const current = readOpenAICatalog(next).models[0];
  assert.equal(current.context, 400000);
  assert.equal(current.outputLimit, 128000);
  assert.equal(current.effort, 'low');
  assert.equal(current.decisions, true);
  assert.equal(current.write, 2.5);
  const second = await prepareModelUpdate(['demo-a'], path, read);
  assert.deepEqual(second.changes, []);
  assert.equal(second.save, undefined);
  assert.equal(JSON.parse(contents()).version, next.version);
});

test('取得失敗、別モデルの資料、無効な上限、照合中の編集では元のファイルを保護します', async t => {
  const {dir, path, original, contents, read} = fixture(t);
  await assert.rejects(prepareModelUpdate(['unknown'], path, read), /対象/);
  for (const body of [details('other'), details('demo-a').replace('400,000', '10'), '<html>エラー</html>']) {
    await assert.rejects(prepareModelUpdate(['demo-a'], path, async name => (name === 'pricing.md' ? pricing : body)));
  }
  await assert.rejects(
    prepareModelUpdate(['demo-a', 'demo-c'], path, async name => {
      if (name === 'models/demo-c.md') throw Error('offline');
      return read(name);
    }),
    /offline/
  );
  assert.equal(contents(), original);
  const proposal = await prepareModelUpdate(['demo-a'], path, read);
  const edited = original + '\n';
  writeFileSync(path, edited);
  assert.throws(expectValue(proposal.save), /照合中/);
  assert.equal(contents(), edited);
  assert.deepEqual(readdirSync(dir), ['openai.json']);
});

test('公開資料の照合には API キーを付けず、推論エンドポイントも呼びません', async t => {
  const {path, read} = fixture(t);
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(url);
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).has('Authorization'), false);
    return new Response(await read(url.replace('https://developers.openai.com/api/docs/', '')));
  });
  const api = await loadProvider(
    () => 'fixture-key',
    async (url, init) => {
      assert.equal(url, 'https://api.openai.com/v1/models');
      assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer fixture-key');
      return Response.json({data: [{id: 'gpt-5.4-mini'}]});
    }
  );
  assert.equal(api.catalog.models.length, 1);
  await prepareModelUpdate(['demo-a'], path);
  assert.deepEqual(calls, [
    'https://developers.openai.com/api/docs/pricing.md',
    'https://developers.openai.com/api/docs/models/demo-a.md'
  ]);
});
