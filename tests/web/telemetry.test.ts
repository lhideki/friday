import assert from 'node:assert/strict';
import test from 'node:test';
import {money} from '../../src/shared/metrics.ts';
import {dashboard} from '../fixtures/dashboard.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

test('右上の集計は推定・最新・履歴再生を区別し、質問費とイベント時点の数値を混同しません', async t => {
  const answer = {known: true, answer: '画面の検査を確認しました。', sources: [] as number[]};
  const {provider} = await fakeProvider(undefined, {QUESTION: answer});
  const gate = Promise.withResolvers<void>();
  const estimateGate = Promise.withResolvers<void>();
  const complete = provider.complete.bind(provider);
  provider.complete = async req => {
    assert.ok(req.task != null);
    if (req.task === 'ESTIMATE') await estimateGate.promise;
    if (['T2', 'T3'].includes(req.task)) await gate.promise;
    return complete(req);
  };
  t.after(() => {
    estimateGate.resolve();
    gate.resolve();
  });
  const {page, base, runtime} = await dashboard(t, {provider, pace: 10});
  await page.goto(base);
  await page.locator('#plan:enabled').waitFor();
  assert.equal(await page.innerText('#telemetryScope'), 'ESTIMATE · 推定前');
  assert.ok(await page.isHidden('#telemetryLatest'));
  await page.click('#plan');
  await page.locator('#telemetryScope').filter({hasText: '推定中'}).waitFor();
  estimateGate.resolve();
  await page.locator('#showBudget:enabled').waitFor();
  assert.equal(await page.innerText('#telemetryScope'), 'ESTIMATE · 推定結果');
  assert.ok(await page.isHidden('#telemetryLatest'));

  const id = runtime.start({iterations: 1, budget: 500000});
  await page.goto(base + '/?run=' + id);
  await page
    .locator('#streamWork')
    .filter({hasText: /2 件を並列処理/})
    .waitFor();
  assert.match(await page.innerText('#telemetryScope'), /^LATEST · E\d+ · 実行中$/);
  assert.ok(await page.isHidden('#telemetryLatest'));
  gate.resolve();
  const state = await runtime.wait(id);
  assert.equal(state.status, 'completed');
  await page.locator('#telemetryScope').filter({hasText: '完了'}).waitFor();
  assert.equal(await page.innerText('#cost'), money(state.cost));
  const tokens = () => page.innerText('#totalTokens');
  const consumed = await tokens();
  assert.equal(consumed, (state.input + state.output).toLocaleString());
  answer.sources = [state.seq];
  await page.click('#askFleet');
  await page.locator('#sendQuestion:enabled').waitFor();
  await page.fill('#questionText', '検査結果は？');
  await page.click('#sendQuestion');
  await page.locator('.qa-item').waitFor();
  await page.click('#closeReport');
  const audit = await (await fetch(base + '/api/runs/' + id + '/audit')).json();
  assert.ok(audit.questionUsage.spent > 0);
  const latestCost = money(state.cost + audit.questionUsage.spent - audit.questionUsage.held);
  assert.equal(await page.innerText('#cost'), latestCost);
  assert.equal(await tokens(), consumed);
  assert.match(await page.innerText('#costLabel'), /質問費含む/);
  assert.match(await page.locator('.telemetry').innerText(), /質問トークン除く/);

  const event = runtime.read(id).events.find(e => e.type === 'usage' && e.cost);
  assert.ok(event);
  await page.click('#row-' + event.seq);
  assert.equal(await page.innerText('#telemetryScope'), 'REPLAY · E' + String(event.seq).padStart(3, '0') + ' 時点');
  assert.ok(await page.isVisible('#telemetryLatest'));
  assert.equal(await tokens(), (event.inputTotal + event.outputTotal).toLocaleString());
  assert.equal(
    await page.innerText('#cost'),
    money(event.total + (event.questionCost ?? 0) - (event.questionHeld ?? 0))
  );
  assert.equal(
    await page.innerText('#balance'),
    money(state.plan.config.budget - event.total - (event.questionCost ?? 0) - event.reserved)
  );
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({width, height: 900});
    assert.ok(await page.locator('.telemetry').evaluate(el => el.scrollWidth <= el.clientWidth + 1), width + 'px');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), width + 'px page');
  }
  await page.click('#telemetryLatest');
  assert.match(await page.innerText('#telemetryScope'), /^LATEST · E\d+ · 完了$/);
  assert.equal(await page.innerText('#cost'), latestCost);
  assert.equal(await tokens(), consumed);
  assert.ok(await page.isHidden('#telemetryLatest'));
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'telemetryScope');
});
