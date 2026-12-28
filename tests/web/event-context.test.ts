import assert from 'node:assert/strict';
import test from 'node:test';
import {money} from '../../src/shared/metrics.ts';
import {dashboard} from '../fixtures/dashboard.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

test('Event Stream に記録済みの補足を表示します。既存の行、費用、再生位置は維持します', async t => {
  const {provider} = await fakeProvider();
  const {page, base, runtime} = await dashboard(t, {provider, pace: 10});
  const id = runtime.start({iterations: 1, budget: 300000});
  await runtime.wait(id);
  const {state, events} = runtime.read(id);
  assert.equal(state.status, 'completed');
  await page.goto(base);
  await page.selectOption('#history', id);
  await page.locator('#streamState').filter({hasText: '完了'}).waitFor();
  const log = page.locator('#log');
  assert.equal(await log.locator('.event').count(), state.seq);
  assert.deepEqual(
    await log.locator('.event').evaluateAll(rows => rows.map(el => el.id)),
    events.toReversed().map(e => 'row-' + e.seq)
  );
  assert.deepEqual(
    await log.locator('.event .money').allTextContents(),
    events.toReversed().map(e => (e.cost ? money(e.cost) : '—'))
  );
  const start = events.find(e => e.type === 'start' && e.effortReason && !e.text.includes(e.effortReason));
  assert.ok(start);
  const row = log.locator('#row-' + start.seq);
  assert.equal(await row.locator('.event-context').textContent(), '配分理由（ルール）：' + start.effortReason);
  assert.ok((await row.locator('.msg').textContent())!.includes(start.text));
  const decision = events.find(e => e.assessment?.status === 'ok' && e.assessment.confidence != null);
  assert.ok(decision);
  const decisionRow = log.locator('#row-' + decision.seq);
  assert.ok(
    (await decisionRow.locator('.event-context').textContent())!.includes(
      '判定の確信度（記録）：' + Math.round(decision.assessment!.confidence! * 100) + '%'
    )
  );
  assert.ok(
    !decision.assessment?.text ||
      !(await decisionRow.locator('.event-context').textContent())!.includes(decision.assessment.text),
    '元のイベントにある判定文を繰り返しません'
  );
  const plain = events.find(e => !e.assessment && !e.effortReason && !e.review && !e.opinion && !e.support);
  assert.ok(plain);
  assert.equal(await log.locator('#row-' + plain.seq + ' .event-context').count(), 0);
  await row.click();
  assert.equal(await page.innerText('#streamState'), '再生位置');
  assert.equal(await log.locator('.event').count(), start.seq);
  assert.equal(await row.locator('.event-context').textContent(), '配分理由（ルール）：' + start.effortReason);
  await page.click('#streamLatest');
  assert.equal(await log.locator('.event').count(), state.seq);
  for (const width of [1440, 768, 390, 320]) {
    await page.setViewportSize({width, height: 900});
    assert.equal(await page.locator('#eventStream').evaluate(el => el.clientHeight + 2), 248);
    assert.ok(
      await log
        .locator('.event-context')
        .evaluateAll(notes => notes.every(n => n.clientWidth <= n.parentElement!.clientWidth))
    );
  }
});
