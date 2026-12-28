import assert from 'node:assert/strict';
import test from 'node:test';
import {dashboard} from '../fixtures/dashboard.ts';
import {decisionResponse, fakeProvider} from '../fixtures/research-fixture.ts';

test('中止をすぐに表示し、遅れて精算した判定料を再読み込みなしで監査と履歴に反映します', async t => {
  const sent = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const {provider, chats} = await fakeProvider(undefined, {}, async (_, init) => {
    const signal = init.signal;
    assert.ok(signal);
    sent.resolve();
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), {once: true}));
    await release.promise;
    return decisionResponse();
  });
  const {base, page, runtime} = await dashboard(t, {provider, pace: 0});
  const id = runtime.start({mission: '一般的なタスク管理ツールを作成してください。追加の査読は不要です。'});
  await sent.promise;
  try {
    await page.goto(base + '/?run=' + id);
    await page.click('#intervene');
    await page.click('#cancel');
    await page.locator('#status').filter({hasText: '中止'}).waitFor();
    assert.equal(await page.locator('#graph[data-live]').count(), 0);
    const cancel = runtime.state(id);
    assert.equal(await page.innerText('#cost'), '$0.000000');
    assert.match(await page.innerText('#result'), /未精算/);
    const ping = await page.waitForResponse(r => r.url().includes('/' + id + '?after=' + cancel.seq + '&'));
    assert.deepEqual(await ping.json(), {unchanged: true, settling: true});
    release.resolve();
    const state = await runtime.wait(id);
    assert.equal(state.status, 'cancelled');
    assert.equal(chats.length, 0);
    await page.locator('#cost').filter({hasText: '$0.000010'}).waitFor();
    assert.equal(await page.innerText('#totalTokens'), '100');
    assert.doesNotMatch(await page.innerText('#result'), /未精算/);
    assert.equal(await page.locator('#log .event').count(), state.seq);
    const path = base + '/api/runs/' + id;
    const audit = await (await fetch(path + '/audit')).json();
    assert.equal(audit.state.report.observer.spent, 10);
    assert.equal(audit.events.at(-1).type, 'usage');
    const idle = await fetch(path + '?after=' + state.seq + '&changes=1');
    assert.deepEqual(await idle.json(), {unchanged: true});
    await page.click('#row-' + cancel.seq);
    assert.equal(await page.innerText('#cost'), '$0.000000');
    assert.match(await page.innerText('#result'), /未精算/);
    await page.click('#follow');
    assert.equal(await page.innerText('#cost'), '$0.000010');
  } finally {
    release.resolve();
    if (runtime.active.has(id)) {
      if (runtime.state(id).status !== 'cancelled') runtime.control(id, 'cancel');
      await runtime.wait(id);
    }
  }
});
