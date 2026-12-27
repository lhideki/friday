import assert from 'node:assert/strict';
import test from 'node:test';
import {counter} from '../fixtures/artifact-fixture.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {dashboard, estimate} from '../fixtures/dashboard.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const usd = (amount: number) => '$' + (amount / 1e6).toFixed(6);

test('別画面の質問の予約と精算をイベントが増えなくても反映し、古い検索承認を解除します', {timeout: 35000}, async t => {
  const fleet = {role: 'Researcher', reason: '保存の制約について公開仕様の裏付けが必要です。', topic: '制約と反証'};
  const answer = {known: true, answer: fleet.reason, sources: [] as number[]};
  const {provider} = await fakeProvider(undefined, {T1: {...counter.T1, fleet}, QUESTION: answer});
  const received = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>(),
    complete = provider.complete.bind(provider);
  provider.complete = async req => {
    if (req.task === 'QUESTION') {
      received.resolve();
      await release.promise;
    }
    return complete(req);
  };
  const {page, runtime, base} = await dashboard(t, {provider, pace: 0, inspectUser: async () => []});
  await page.goto(base);
  await page.fill('#mission', 'タスク管理アプリを作成してください。追加の査読は不要です。');
  await page.fill('#budget', '1.000000');
  await page.click('#settings summary');
  await page.fill('#iterations', '1');
  await estimate(page);
  await page.click('#start');
  await page.click('#confirmRun');
  await page.locator('#managerProposal').waitFor();
  const [{id}] = runtime.list();
  const paused = await runtime.wait(id);
  assert.equal(paused.status, 'paused');
  const assessment = expectValue(runtime.read(id).events.find(e => e.type === 'fleet_assessment'));
  answer.sources = [assessment.seq];
  await page.check('#allowExtra');
  const controller = await expectValue(page.context().browser()).newPage();
  controller.setDefaultTimeout(8000);
  await controller.goto(base + '/?run=' + id);
  await controller.locator('#managerProposal').waitFor();
  await controller.click('#dismissIntervention');
  await controller.click('#askFleet');
  await controller.locator('#sendQuestion:enabled').waitFor();
  await controller.fill('#questionText', '@Manager なぜ Researcher の参加を提案しましたか？');
  await controller.click('#sendQuestion');
  try {
    await received.promise;
    const held = expectValue(runtime.state(id).questionUsage);
    assert.ok(held.held > 0);
    assert.equal(held.spent, held.held);
    const remaining = (spent: number) => paused.plan.config.budget - paused.cost - paused.reserved - spent;
    if (process.env.FRIDAY_REVIEW_IMAGE) {
      // Wait for at least one poll after the reservation.
      await page.waitForResponse(r => r.url().includes('/' + id + '?after=' + paused.seq));
      await page.locator('#interventionDialog').screenshot({path: process.env.FRIDAY_REVIEW_IMAGE});
    }
    await page.waitForFunction(
      value => document.getElementById('balance')?.textContent === value,
      usd(remaining(held.spent))
    );
    assert.equal(await page.textContent('#cost'), usd(paused.cost));
    assert.ok((await page.innerText('#searchQuote')).includes('残予算 ' + usd(remaining(held.spent))));
    assert.equal(await page.isChecked('#allowExtra'), false);
    assert.equal(await page.isDisabled('#resume'), true);
    assert.equal(runtime.state(id).seq, paused.seq);
    release.resolve();
    await controller.locator('.qa-item').waitFor();
    const settled = expectValue(runtime.state(id).questionUsage);
    assert.ok(settled.spent > 0 && settled.spent < held.spent);
    assert.equal(settled.held, 0);
    await page.waitForFunction(
      value => document.getElementById('cost')?.textContent === value,
      usd(paused.cost + settled.spent)
    );
    assert.equal(await page.textContent('#balance'), usd(remaining(settled.spent)));
    assert.ok((await page.innerText('#searchQuote')).includes('残予算 ' + usd(remaining(settled.spent))));
    assert.equal(await page.isChecked('#allowExtra'), false);
    assert.equal(runtime.state(id).seq, paused.seq);
    assert.equal(await page.locator('#log .event').count(), paused.seq);
    await page.click('#dismissIntervention');
    await page.locator('#position').evaluate((el: HTMLInputElement, seq) => {
      el.value = String(seq);
      el.dispatchEvent(new Event('input'));
    }, paused.seq);
    // Replaying the recorded checkpoint must not retroactively add the question.
    assert.equal(await page.textContent('#cost'), usd(paused.cost));
    await page.click('#follow');
    assert.equal(await page.textContent('#cost'), usd(paused.cost + settled.spent));
  } finally {
    release.resolve();
    await controller.close();
  }
});
