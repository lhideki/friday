import assert from 'node:assert/strict';
import test from 'node:test';
import type {Plan} from '../../src/contracts/index.ts';
import {dashboard, estimate} from '../fixtures/dashboard.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

test('Reporter の執筆予算の前後で、見積もりと実行確認に同じ報告方式を明示します', async t => {
  const {provider, chats} = await fakeProvider();
  const {page, base} = await dashboard(t, {provider, pace: 0});
  await page.goto(base);
  await page.locator('#plan:enabled').waitFor();
  await page.fill('#mission', '確認結果を簡潔に説明してください。');
  await page.click('#settings summary');
  await page.fill('#iterations', '1');
  await page.uncheck('#allowJoins');
  const quote = async (action: () => Promise<void>): Promise<Plan> => {
    const pending = page.waitForResponse(r => r.url() === base + '/api/plan' && r.ok());
    await action();
    return (await pending).json();
  };
  const initial = await quote(() => estimate(page));
  const budget = initial.config.budget;
  assert.ok(initial.officers?.find(o => o.role === 'Reporter')?.document);
  for (const delta of [-1, 0, 1]) {
    await page.fill('#budget', ((budget + delta) / 1e6).toFixed(6));
    const preview = await quote(() => estimate(page));
    const label = delta < 0 ? '記録から構成' : '根拠から執筆予定';
    const reporter = preview.officers?.find(o => o.role === 'Reporter');
    assert.ok(reporter);
    assert.equal(!!reporter.document, delta >= 0);
    await page.click('#showBudget');
    assert.ok((await page.innerText('#breakdown')).includes(label));
    await page.click('#closeBudget');
    const confirmation = await quote(() => page.click('#start'));
    await page.locator('#runDialog[open]').waitFor();
    assert.deepEqual(
      confirmation.officers?.find(o => o.role === 'Reporter'),
      reporter
    );
    assert.ok((await page.innerText('#runOfficers')).includes(label));
    await page.click('#cancelRun');
  }
  assert.deepEqual(
    chats.map(c => c.task),
    ['ESTIMATE']
  );
});
