import assert from 'node:assert/strict';
import test from 'node:test';
import {chromium} from 'playwright';
import {expectValue} from '../fixtures/assertions.ts';
import {dashboard, estimate} from '../fixtures/dashboard.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

test('Event Stream は通信図の直上で並列作業を追跡し、履歴の閲覧中も高さと読んでいる行を保ちます', async t => {
  const {provider} = await fakeProvider();
  const gate = Promise.withResolvers<void>();
  const complete = provider.complete.bind(provider);
  provider.complete = async req => {
    assert.ok(req.task != null);
    if (['T2', 'T3'].includes(req.task)) await gate.promise;
    return complete(req);
  };
  const {base, page, runtime} = await dashboard(t, {provider, pace: 10});
  const id = runtime.start({iterations: 1, budget: 300000});
  t.after(() => gate.resolve());
  await page.goto(base);
  const stream = page.locator('#eventStream:has(+ .main)');
  await stream.getByText(/2 件を並列処理.*T2 成果物の作成.*T3 受入試験の設計/).waitFor();
  assert.equal(await page.isDisabled('#allowJoins'), true);
  assert.equal(await page.isVisible('#graph'), true);
  await page.setViewportSize({width: 1440, height: 900});
  const initialFold = await page.locator('#graph').boundingBox();
  assert.ok(initialFold && initialFold.y < 900, '通信図の先頭が初期画面内にあります');
  assert.equal(await page.isVisible('#metricsLink'), true);
  assert.equal(await page.getAttribute('#metricsLink', 'href'), '#metrics');
  assert.equal(await page.locator('.main + #metrics').count(), 1);
  assert.equal(await page.isChecked('#allowJoins'), true);
  assert.equal(
    await stream.locator('.event .actor').evaluateAll(nodes => nodes.some(n => n.scrollWidth > n.clientWidth + 1)),
    false
  );
  const height = async () => stream.evaluate((el: HTMLElement) => el.offsetHeight);
  const fixed = await height();
  assert.equal(fixed, 248);
  assert.equal(await page.innerText('#streamState'), '実行中');
  const time = await page.innerText('#streamTime');
  await page.waitForFunction(prev => document.querySelector('#streamTime')!.textContent !== prev, time);
  const idle = await fetch(base + '/api/runs/' + id + '?after=' + runtime.state(id).seq + '&changes=1');
  assert.deepEqual(await idle.json(), {unchanged: true});
  await page.route('**/api/runs/*&changes=1', route => route.abort(), {times: 1});
  await page.waitForFunction(() => document.querySelector('#streamState')!.textContent === '再接続中');
  await page.waitForFunction(() => document.querySelector('#streamState')!.textContent === '実行中');
  const anchor = () => page.locator('#row-1').evaluate((el: HTMLElement) => el.offsetTop - el.parentElement!.scrollTop);
  await page.locator('#log').evaluate(el => {
    el.scrollTop = el.scrollHeight;
  });
  const before = await anchor();
  gate.resolve();
  const state = await runtime.wait(id);
  assert.equal(state.status, 'completed');
  await page.waitForFunction(() => document.querySelector('#streamState')!.textContent === '完了');
  assert.equal(await height(), fixed);
  assert.equal(await anchor(), before);
  assert.equal(await page.locator('#log .event').count(), state.seq);
  assert.equal(await page.locator('#log .event').first().getAttribute('id'), 'row-' + state.seq);
  await page.click('#streamLatest');
  assert.equal(await page.locator('#log').evaluate(el => el.scrollTop), 0);
  await page.click('#row-2');
  assert.equal(await page.innerText('#streamState'), '再生位置');
  assert.equal(await page.locator('#log .event').count(), 2);
  assert.equal(await height(), fixed);
  await page.click('#reset');
  assert.equal(await page.locator('#log .event').count(), 0);
  assert.equal(await height(), fixed);
  await page.click('#streamLatest');
  assert.equal(await page.locator('#log .event').count(), state.seq);
  for (const width of [1280, 768, 390, 320]) {
    await page.setViewportSize({width, height: 800});
    assert.equal(await height(), fixed);
    assert.ok(
      await stream.evaluate(
        el =>
          [el, ...el.querySelectorAll('.panel-title,.stream-bar,#log')].every(
            item => item.scrollWidth <= item.clientWidth + 1
          ) && el.querySelector('#log')!.clientHeight > 80
      ),
      width + 'px'
    );
  }
  await page.selectOption('#history', '');
  await estimate(page);
  assert.equal(await stream.isVisible(), false);
  assert.equal(await page.locator('#log .event').count(), 0);
});

test('Event Stream は一時停止中も別の画面からの再開と完了を追跡します', async t => {
  const {base, page, runtime} = await dashboard(t, {pace: 30});
  const id = runtime.start({mission: '文章の文字数と頻出語を調べてください。\n原文：red red blue', budget: 0});
  runtime.control(id, 'pause');
  const paused = await runtime.wait(id);
  assert.equal(paused.status, 'paused');
  const controller = await expectValue(page.context().browser()).newPage();
  controller.setDefaultTimeout(8000);
  await Promise.all([page.goto(base), controller.goto(base)]);
  await page.locator('#streamState').filter({hasText: '一時停止'}).waitFor();
  const time = await page.innerText('#streamTime');
  const ping = await page.waitForResponse(
    r =>
      new URL(r.url()).pathname === '/api/runs/' + id &&
      new URL(r.url()).searchParams.get('after') === String(paused.seq) &&
      new URL(r.url()).searchParams.get('changes') === '1',
    {
      timeout: 3500
    }
  );
  assert.deepEqual(await ping.json(), {unchanged: true});
  assert.equal(await page.innerText('#streamTime'), time);
  assert.equal(await page.locator('#log .event').count(), paused.seq);
  await controller.click('#intervene');
  await controller.click('#resume');
  await page.locator('#streamState').filter({hasText: '完了'}).waitFor();
  const {state, events} = runtime.read(id);
  assert.equal(state.status, 'completed');
  assert.equal(state.cost, 0);
  assert.equal(runtime.list().length, 1);
  assert.equal(events.filter(e => e.type === 'resume').length, 1);
  assert.equal(await page.locator('#log .event').count(), state.seq);
  assert.equal(await page.locator('#log .event').first().getAttribute('id'), 'row-' + state.seq);
  assert.equal(await page.isDisabled('#intervene'), true);
});

test('固定したロゴ、実行と再生のアニメーション、動きを減らす設定を確認します', async t => {
  const {provider} = await fakeProvider();
  const release = Promise.withResolvers<void>();
  const complete = provider.complete.bind(provider);
  provider.complete = async request => {
    if (request.task === 'T2') await release.promise;
    return complete(request);
  };
  const {base, page, runtime} = await dashboard(t, {provider});
  await page.goto(base);
  await estimate(page);
  assert.ok(await page.isHidden('#runningMark'));
  assert.equal(await page.getAttribute('link[rel="icon"]', 'href'), '/branding/friday-mark.svg');
  assert.ok(
    await page.locator('.brand img').evaluateAll((images: HTMLImageElement[]) => images.every(i => i.naturalWidth > 0))
  );
  assert.match(
    expectValue(await page.locator('.brand img').first().getAttribute('alt')),
    /Fleet Remix System — Day One$/
  );
  for (const path of [
    '/branding/friday-mark.svg',
    '/branding/friday-running.svg',
    '/branding/friday-logo-dark.svg',
    '/favicon.ico'
  ]) {
    const res = await fetch(base + path);
    assert.match(expectValue(res.headers.get('content-type')), /image\/svg\+xml/);
    assert.match(await res.text(), /^<svg/);
  }
  assert.equal((await fetch(base + '/docs/branding/friday-preview.html')).status, 404);
  await page.click('#start');
  // Keep the mock running until the server accepts the pause. Neither
  // Playwright's click speed nor the speed of the mock determines the state.
  try {
    await page.click('#confirmRun');
    await page.locator('#runningMark').waitFor();
    const [accepted] = await Promise.all([
      page.waitForResponse(res => res.url().endsWith('/control') && res.request().method() === 'POST'),
      page.click('#pause')
    ]);
    assert.ok(accepted.ok());
  } finally {
    release.resolve();
  }
  await page.locator('#runningMark').waitFor({state: 'hidden'});
  const [row] = runtime.list();
  await runtime.wait(row.id);
  assert.equal(runtime.state(row.id).status, 'paused');
  await page.click('#dismissIntervention');
  await page.click('#play');
  assert.ok(await page.isVisible('#runningMark'));
  await page.emulateMedia({reducedMotion: 'reduce'});
  assert.ok(await page.isHidden('#runningMark'));
  await page.click('#play');
  await page.emulateMedia({reducedMotion: 'no-preference'});
  assert.ok(await page.isHidden('#runningMark'));
  runtime.control(row.id, 'cancel');
});

test('明暗両方のロゴで Day One までがワードマークの幅に収まります', async t => {
  const browser = await chromium.launch({chromiumSandbox: true});
  t.after(() => browser.close());
  const page = await browser.newPage();
  for (const name of ['friday-logo', 'friday-logo-dark']) {
    await page.goto(new URL('../../web/branding/' + name + '.svg', import.meta.url).href);
    assert.equal(await page.locator('text').textContent(), 'FLEET REMIX SYSTEM — DAY ONE');
    const box = await page.locator('text').evaluate((e: SVGTextElement) => {
      const {x, y, width, height} = e.getBBox();
      return {x, y, width, height};
    });
    assert.ok(
      box.x >= 156 && box.x + box.width <= 455 && box.y >= 95 && box.y + box.height <= 152,
      JSON.stringify(box)
    );
  }
});
