import assert from 'node:assert/strict';
import test from 'node:test';
import {openAIModels} from '../../src/models/catalog.ts';
import {dashboard} from '../fixtures/dashboard.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

test('生成の一覧と指定は利用できる4候補に限り、過去のモデルの実績は表示します', async t => {
  const {provider, chats, decisions, searches} = await fakeProvider();
  const legacy = 'gpt-5.4-mini';
  const allowed = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.3-astra'];
  let ids = openAIModels.map(m => m.id);
  provider.refresh = async () => {
    provider.catalog = {
      ...provider.catalog,
      models: openAIModels.filter(m => ids.includes(m.id)),
      discovery: {error: '', checkedAt: Date.now(), count: ids.length}
    };
    return provider.catalog;
  };
  const {runtime, page, base} = await dashboard(t, {provider});
  runtime.observations.add(
    {id: 'past', iteration: 1, plan: {catalog: provider.catalog}},
    {id: 'T1', agent: 'lead', cap: 'cap.design', model: legacy, system: 'system2', api: 'responses', effort: 'high'},
    1,
    25,
    1
  );
  await page.goto(base);
  await page.locator('#plan:enabled').waitFor();
  await page.click('#settings summary');
  const options = () => page.locator('#engine option').allTextContents();
  assert.deepEqual(await options(), ['LLM · 自動選択', ...allowed]);
  await page.selectOption('#engine', 'id:gpt-6.2-sol');
  await page.click('#catalogButton');
  assert.match(await page.innerText('#availability'), /System 2 候補 4 件/);
  assert.deepEqual(await page.locator('#table td:first-child').allTextContents(), allowed);
  assert.ok((await page.innerText('#statistics')).includes(legacy));
  const post = (path: string, model: string) =>
    page.request.post(base + path, {
      headers: {'x-friday': '1'},
      data: {mission: '案内文を書いてください。', live: true, model, compare: true, confirm: true}
    });
  for (const path of ['/api/plan', '/api/runs']) {
    const rejected = await post(path, legacy);
    assert.equal(rejected.status(), 400);
    assert.match((await rejected.json()).error, /System 2/);
  }
  ids = [legacy, 'gpt-6.2-sol'];
  await page.click('#refreshCatalog');
  await page.locator('#availability').filter({hasText: '候補 1 件'}).waitFor();
  assert.deepEqual(await options(), ['LLM · 自動選択', 'gpt-6.2-sol']);
  assert.equal(await page.inputValue('#engine'), 'id:gpt-6.2-sol');
  assert.equal((await post('/api/runs', 'gpt-6.3-astra')).status(), 400);
  ids = [legacy];
  await page.click('#refreshCatalog');
  await page.locator('#availability').filter({hasText: '生成モデルがありません'}).waitFor();
  assert.deepEqual(await options(), ['LLM · 自動選択']);
  assert.ok((await page.innerText('#statistics')).includes(legacy));
  await page.click('#closeCatalog');
  assert.match(await page.innerText('#provider'), /System 2/);
  assert.equal(chats.length + decisions.length + searches.length, 0);
  assert.equal(runtime.list().length, 0);
});
