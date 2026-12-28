import assert from 'node:assert/strict';
import test from 'node:test';
import {dashboard} from '../fixtures/dashboard.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

test('LIVE TRACE は確定イベントが増えない間も追記され、監査・再生位置・費用を変えません', async t => {
  const {provider} = await fakeProvider();
  const real = provider.complete!;
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  let started = false;
  provider.complete = async call => {
    if (!started && call.onTrace) {
      started = true;
      call.onTrace('summary', '根拠を比較しています。');
      await first.promise;
      call.onTrace('output', '候補を検証しています。');
      await second.promise;
    }
    return real(call);
  };
  const {runtime, page, base} = await dashboard(t, {provider, pace: 0});
  const id = runtime.start({iterations: 1, budget: 100000});
  try {
    await page.goto(base);
    await page.selectOption('#history', id);
    await page.locator('#log .live-trace').filter({hasText: '根拠を比較'}).waitFor();
    const before = runtime.read(id);
    assert.equal(await page.locator('#log .event').count(), before.state.seq);
    const cost = await page.innerText('#cost');
    first.resolve();
    await page.locator('#log .live-trace').filter({hasText: '候補を検証'}).waitFor();
    assert.equal(runtime.state(id).seq, before.state.seq);
    assert.equal(await page.locator('#log .event').count(), before.state.seq);
    assert.equal(await page.innerText('#cost'), cost);
    assert.equal(await page.locator('#log .live-trace').count(), 2);
    assert.match(await page.locator('#log .live-trace').first().innerText(), /候補を検証/);
    assert.doesNotMatch(JSON.stringify(runtime.read(id)), /根拠を比較しています/);
    await page.locator('#position').evaluate((el: HTMLInputElement) => {
      el.value = '1';
      el.dispatchEvent(new Event('input', {bubbles: true}));
    });
    assert.equal(await page.locator('#log .live-trace').count(), 0);
    await page.click('#streamLatest');
    assert.equal(await page.locator('#log .live-trace').count(), 2);
    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({width, height: 900});
      assert.ok(await page.locator('#log').evaluate(el => el.scrollWidth <= el.clientWidth));
    }
    await page.setViewportSize({width: 1440, height: 900});
    if (process.env.FR_IDEA_SCREENSHOT) await page.screenshot({path: process.env.FR_IDEA_SCREENSHOT});
  } finally {
    first.resolve();
    second.resolve();
    await runtime.wait(id);
  }
});

test('並列の別エージェントから届く途中出力が同じログに交錯します', async t => {
  const {provider} = await fakeProvider();
  const real = provider.complete!;
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const emitters = new Map<string, NonNullable<Parameters<typeof real>[0]['onTrace']>>();
  provider.complete = async call => {
    if (['T2', 'T3'].includes(call.task ?? '') && call.onTrace && !emitters.has(call.task!)) {
      emitters.set(call.task!, call.onTrace);
      if (emitters.size === 2) ready.resolve();
      await release.promise;
    }
    return real(call);
  };
  const {runtime, page, base} = await dashboard(t, {provider, pace: 0});
  const id = runtime.start({iterations: 1, budget: 100000});
  try {
    await page.goto(base);
    await page.selectOption('#history', id);
    await Promise.race([
      ready.promise,
      new Promise((_, reject) => setTimeout(() => reject(Error('並列作業の開始を確認できませんでした。')), 5000))
    ]);
    const seq = runtime.state(id).seq;
    emitters.get('T2')!('output', '成果物を作成中');
    await page.locator('.live-trace').filter({hasText: '成果物を作成中'}).waitFor();
    emitters.get('T3')!('summary', '試験条件を検討中');
    await page.locator('.live-trace').filter({hasText: '試験条件を検討中'}).waitFor();
    assert.equal(runtime.state(id).seq, seq);
    assert.match(await page.locator('.live-trace').first().innerText(), /T3.*SUMMARY.*試験条件を検討中/s);
    assert.match(await page.locator('.live-trace').nth(1).innerText(), /T2.*OUTPUT.*成果物を作成中/s);
  } finally {
    release.resolve();
    await runtime.wait(id);
  }
});

test('LIVE TRACE はトークンを同じ行に連結し、改行で次の行を作ります', async t => {
  const {provider} = await fakeProvider();
  const real = provider.complete!;
  const ready = Promise.withResolvers<NonNullable<Parameters<typeof real>[0]['onTrace']>>();
  const release = Promise.withResolvers<void>();
  let started = false;
  provider.complete = async call => {
    if (!started && call.onTrace) {
      started = true;
      ready.resolve(call.onTrace);
      await release.promise;
    }
    return real(call);
  };
  const {runtime, page, base} = await dashboard(t, {provider, pace: 0});
  const id = runtime.start({iterations: 1, budget: 100000});
  try {
    await page.goto(base);
    await page.selectOption('#history', id);
    const emit = await ready.promise;
    const seq = runtime.state(id).seq;
    const fragments = ['主要', 'な', '検証', '項目', 'を', '確認', 'し', 'ます', '。'];
    emit('output', fragments[0]);
    const log = page.locator('#log');
    await log.locator('.live-trace').filter({hasText: '主要'}).waitFor();
    const firstId = await log.locator('.live-trace').first().getAttribute('data-trace-id');
    for (const part of fragments.slice(1)) emit('output', part);
    await log.locator('.live-trace').filter({hasText: '。'}).waitFor();
    if (process.env.FR_TRACE_BEFORE) await log.screenshot({path: process.env.FR_TRACE_BEFORE});
    assert.equal(await log.locator('.live-trace').count(), 1);
    assert.equal(await log.locator('.live-trace .msg').innerText(), fragments.join(''));
    assert.equal(await log.locator('.live-trace').getAttribute('data-trace-id'), firstId);
    emit('output', '\n');
    emit('output', '次の');
    emit('output', '項目');
    await log.locator('.live-trace .msg').filter({hasText: '次の項目'}).waitFor();
    assert.equal(await log.locator('.live-trace').count(), 2);
    assert.equal(await log.locator('.live-trace .msg').first().innerText(), '次の項目');
    assert.equal(runtime.state(id).seq, seq);
    if (process.env.FR_TRACE_AFTER) await log.screenshot({path: process.env.FR_TRACE_AFTER});
  } finally {
    release.resolve();
    await runtime.wait(id);
  }
});
