import assert from 'node:assert/strict';
import test from 'node:test';
import {dashboard, runner} from '../fixtures/dashboard.ts';

test('介入操作の応答待ちに重複送信せず、次の指示を保持します', async t => {
  let id: string;
  const {base, page, runtime} = await dashboard(t, {
    pace: 0,
    runner: async () => {
      runtime.control(id, 'pause');
      return runner();
    }
  });
  id = runtime.start({mission: 'タスク管理アプリを作成', fault: false});
  assert.equal((await runtime.wait(id)).status, 'paused');
  await page.goto(base + '/?run=' + id);
  await page.click('#intervene');
  const received = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let calls = 0;
  await page.route('**/api/runs/*/control', async route => {
    calls++;
    if (calls === 1) {
      const response = await route.fetch();
      received.resolve();
      await release.promise;
      await route.fulfill({response});
    } else if (calls === 2) {
      await route.fulfill({status: 400, contentType: 'application/json', body: '{"error":"再試行してください。"}'});
    } else {
      await route.continue();
    }
  });
  try {
    await page.fill('#message', '成果物を確認してください。');
    await page.click('#steer');
    await received.promise;
    // A poll sees the accepted instruction before the POST response arrives.
    await page.locator('#pendingList li').first().waitFor();
    if (process.env.FRIDAY_REVIEW_IMAGE)
      await page.locator('#interventionDialog').screenshot({path: process.env.FRIDAY_REVIEW_IMAGE});
    assert.ok(await page.isDisabled('#steer'));
    assert.ok(await page.isDisabled('#resume'));
    assert.ok(await page.isDisabled('#undo'));
    assert.ok(await page.isDisabled('#cancel'));
    assert.ok(await page.isEnabled('#message'));
    // A second click cannot enqueue the same instruction.
    await page.locator('#steer').evaluate(button => (button as HTMLButtonElement).click());
    await page.fill('#message', '次の指示も保持してください。');
    release.resolve();
    await page.locator('#steer:enabled').waitFor();
    assert.equal(calls, 1);
    assert.equal(await page.inputValue('#message'), '次の指示も保持してください。');
    assert.equal(runtime.read(id).state.pending.length, 1);
    // A failed submission must also retain the draft and unlock the controls.
    await page.click('#steer');
    await page.waitForFunction(
      () => document.getElementById('interventionNotice')?.textContent === '再試行してください。'
    );
    await page.locator('#steer:enabled').waitFor();
    assert.equal(await page.inputValue('#message'), '次の指示も保持してください。');
    await page.click('#steer');
    await page.waitForFunction(() => document.querySelectorAll('#pendingList li').length === 2);
    await page.locator('#steer:enabled').waitFor();
    assert.equal(await page.inputValue('#message'), '');
    assert.equal(calls, 3);
    assert.deepEqual(
      runtime.read(id).state.pending.map(i => i.message),
      ['成果物を確認してください。', '次の指示も保持してください。']
    );
  } finally {
    release.resolve();
  }
});
