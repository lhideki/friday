import assert from 'node:assert/strict';
import test from 'node:test';
import type {Page} from 'playwright';
import {dashboard} from '../fixtures/dashboard.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

async function sweeps(page: Page) {
  return page.locator('#nodes .node').evaluateAll(cards =>
    cards.flatMap(card =>
      card
        .getAnimations({subtree: true})
        .filter(a => a instanceof CSSAnimation && a.animationName === 'nodeSweep')
        .map(a => [card.id, a.playState])
    )
  );
}

test('最新の実行で着手した個体だけを強調し、停止や再生では走査を止めます', async t => {
  const {provider} = await fakeProvider();
  const complete = provider.complete.bind(provider);
  const gates = new Map(
    ['T2', 'T3', 'T4', 'VERIFIER', 'OBSERVER', 'REPORTER'].map(id => [id, Promise.withResolvers<void>()])
  );
  provider.complete = async call => {
    await gates.get(call.task ?? '')?.promise;
    return complete(call);
  };
  const {runtime, base, page} = await dashboard(t, {provider, pace: 0});
  const id = runtime.start({
    strategy: 'hierarchical',
    iterations: 1,
    budget: 5000000,
    languageRoles: true,
    allowJoins: false
  });
  try {
    await page.goto(base + '/?run=' + id);
    await page.locator('#node-data[data-active]').waitFor();
    const parallel = runtime.state(id).seq;
    const both = [
      ['node-ui', 'running'],
      ['node-data', 'running']
    ];
    assert.deepEqual(
      await page.locator('#nodes .running').evaluateAll(els => els.map(e => e.id)),
      both.map(([name]) => name)
    );
    assert.deepEqual(await sweeps(page), both);
    await page.setViewportSize({width: 390, height: 844});
    const geometry = () =>
      page.locator('#nodes .node').evaluateAll(els => els.map(e => e.getBoundingClientRect().toJSON()));
    const before = await geometry();
    assert.ok(before.every(box => box.x >= 0 && box.right <= 390));
    await page.emulateMedia({reducedMotion: 'reduce'});
    assert.deepEqual(await sweeps(page), []);
    assert.equal(await page.locator('#graph[data-live] .running .state').count(), 2);
    const badge = (id: string) => page.locator(id + ' .state').evaluate(el => getComputedStyle(el).backgroundColor);
    assert.notEqual(await badge('#node-ui'), await badge('#node-reporter'));
    assert.deepEqual(await geometry(), before);
    await page.emulateMedia({reducedMotion: 'no-preference'});
    await page.setViewportSize({width: 1280, height: 720});
    assert.deepEqual(await sweeps(page), both);
    await page.click('#row-' + parallel);
    assert.deepEqual(await sweeps(page), []);
    await page.click('#follow');
    assert.deepEqual(await sweeps(page), both);
    gates.get('T2')!.resolve();
    await page.locator('#node-ui.done').waitFor();
    assert.deepEqual(await sweeps(page), [['node-data', 'running']]);
    await page.click('#intervene');
    await page.locator('#status').filter({hasText: '停止待ち'}).waitFor();
    assert.deepEqual(await sweeps(page), []);
    gates.get('T3')!.resolve();
    await page.locator('#resume:enabled').waitFor();
    assert.equal(runtime.state(id).status, 'paused');
    assert.deepEqual(await sweeps(page), []);
    await page.click('#resume');
    await page.locator('#node-lead.running').waitFor();
    await page.click('#node-lead [data-step="lead"]');
    assert.match(await page.innerText('#node-lead .active-badge'), /T4/);
    assert.deepEqual(await sweeps(page), [['node-lead', 'running']]);
    gates.get('T4')!.resolve();
    for (const [task, card] of [
      ['VERIFIER', 'reviewer'],
      ['OBSERVER', 'observer'],
      ['REPORTER', 'reporter']
    ]) {
      await page.locator('#node-' + card + '.running').waitFor();
      assert.deepEqual(await sweeps(page), [['node-' + card, 'running']]);
      gates.get(task)!.resolve();
    }
    await page.locator('#status').filter({hasText: '完了'}).waitFor();
    assert.deepEqual(await sweeps(page), []);
    await page.click('#row-' + parallel);
    assert.equal(await page.locator('#nodes .running').count(), 2);
    assert.deepEqual(await sweeps(page), []);
    await page.click('#play');
    assert.deepEqual(await sweeps(page), []);
  } finally {
    for (const gate of gates.values()) gate.resolve();
    await runtime.wait(id);
  }
});

test('並列処理の一方が応答なしで終了した場合と、画面の再接続中に稼働を誤表示しません', async t => {
  const {provider} = await fakeProvider();
  const complete = provider.complete.bind(provider);
  const release = Promise.withResolvers<void>();
  provider.complete = async call => {
    if (call.task === 'T2') throw Error('模擬通信エラー');
    if (call.task === 'T3') await release.promise;
    return complete(call);
  };
  const {runtime, base, page} = await dashboard(t, {provider, pace: 0});
  const id = runtime.start({strategy: 'hierarchical', iterations: 1, budget: 5000000, allowJoins: false});
  try {
    await page.goto(base + '/?run=' + id);
    await page.locator('#node-ui.stopped').waitFor();
    assert.deepEqual(runtime.state(id).running, ['T3']);
    assert.deepEqual(await sweeps(page), [['node-data', 'running']]);
    const poll = '**/api/runs/' + id + '?*changes=1*';
    await page.route(poll, route => route.abort());
    await page.locator('#streamState').filter({hasText: '再接続中'}).waitFor();
    assert.deepEqual(await sweeps(page), []);
    await page.unroute(poll);
    await page.locator('#graph[data-live]').waitFor();
    assert.deepEqual(await sweeps(page), [['node-data', 'running']]);
    release.resolve();
    await page.locator('#status').filter({hasText: '失敗'}).waitFor();
    assert.deepEqual(await sweeps(page), []);
  } finally {
    release.resolve();
    await runtime.wait(id);
  }
});
