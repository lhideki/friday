import assert from 'node:assert/strict';
import test from 'node:test';
import {expectValue} from '../fixtures/assertions.ts';
import {dashboard, estimate} from '../fixtures/dashboard.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';
import {counter} from '../fixtures/artifact-fixture.ts';

test('設計の出力不足と項目制約を区別し、再試行を T1 の担当に表示します', async t => {
  const {provider, chats} = await fakeProvider();
  const complete = provider.complete.bind(provider);
  let turn = 0;
  provider.complete = async request => {
    const result = await complete(request);
    if (request.task !== 'T1') return result;
    turn++;
    if (turn === 1) return {...result, text: '', output: expectValue(request.limit), reasoningTokens: request.limit};
    if (turn === 2) return {...result, text: JSON.stringify({...counter.T1, contract: 'private-raw'.repeat(200)})};
    return result;
  };
  const {runtime, base, page} = await dashboard(t, {
    provider,
    pace: 0,
    inspectUser: async () => Array(5).fill({name: '操作を確認', ok: true})
  });
  await page.goto(base);
  await page.selectOption('#strategy', 'hierarchical');
  await page.fill('#budget', '1');
  await estimate(page);
  await page.click('#start');
  await page.click('#confirmRun');
  await page.locator('#streamState').filter({hasText: '完了'}).waitFor();
  const {id} = runtime.list()[0];
  const {events, state} = runtime.read(id);
  const attempts = chats.filter(c => c.task === 'T1');
  assert.equal(attempts.length, 3);
  assert.equal(attempts[0].effort, 'high');
  assert.equal(attempts[1].effort, 'low');
  assert.match(attempts[1].prompt, /出力上限.*6000/);
  assert.match(attempts[2].prompt, /contract は1〜2000文字/);
  assert.deepEqual(attempts[0].schema.properties.contract, {type: 'string', minLength: 1, maxLength: 2000});
  assert.doesNotMatch(JSON.stringify([events, chats]), /private-raw/);
  const retries = events.filter(e => e.type === 'retry');
  assert.equal(retries.length, 2);
  assert.equal(state.status, 'completed');
  assert.ok(events.every(e => e.total + e.reserved <= state.plan.config.budget));
  const calls = events.filter(e => e.type === 'model_call' && e.system === 'system2' && e.task === 'T1');
  assert.equal(calls.length, attempts.length);
  for (const [i, call] of calls.entries()) {
    await page.click('#row-' + call.seq);
    const line = page.locator('#node-lead .effort-line');
    assert.equal(await line.locator('.generation-model').innerText(), attempts[i].model);
    assert.ok((await line.locator('.effort-value').innerText()).endsWith(expectValue(attempts[i].effort)));
    assert.ok((await page.getAttribute('#node-lead .node-select', 'aria-label'))?.includes(attempts[i].model));
    await page.click('#follow');
  }
  const row = page.locator('#row-' + retries[1].seq);
  assert.match(await row.innerText(), /Manager[\s\S]*RETRY[\s\S]*contract/);
  assert.equal(await row.getAttribute('data-role'), 'Manager');
  await row.click();
  assert.match(await page.innerText('#node-lead'), /RETRY/);
  assert.doesNotMatch(await page.innerText('#node-router'), /RETRY|contract は/);
});

test('分類の出典と今回の役割数を表示し、全構造で実行可能な通信図を描く', async t => {
  const {base, page} = await dashboard(t);
  await page.goto(base);
  await estimate(page);
  await page.click('#taxonomyButton');
  assert.equal(await page.locator('#taxonomyItems section').count(), 13);
  assert.match(await page.locator('#taxonomyItems h3').first().innerText(), /階層型/);
  const structures = page.locator('#taxonomyItems section');
  assert.match(await structures.first().innerText(), /Researcher → Manager・ToolMaker/);
  const solo = await structures.filter({hasText: '単一構成'}).innerText();
  assert.match(solo, /Researcher \(Generalist が兼務\)/);
  assert.doesNotMatch(solo, /ToolMaker/);
  await page.selectOption('#taxonomyAxis', 'roles');
  assert.equal(await page.locator('#taxonomyItems section').count(), 34);
  assert.match(await page.innerText('#taxonomyItems'), /ToolMaker/);
  assert.match(await page.innerText('#taxonomyItems'), /編成中 ×2/);
  await page.fill('#taxonomySearch', 'リサーチャー');
  assert.equal(await page.locator('#taxonomyItems section').count(), 1);
  assert.match(await page.innerText('#taxonomyItems'), /Researcher/);
  assert.match(await page.innerText('#taxonomyItems'), /1〜3 個体/);
  assert.ok(await page.locator('#taxonomyItems a[href*="tools-web-search"]').isVisible());
  await page.selectOption('#taxonomyAxis', 'topologies');
  assert.equal(await page.locator('#taxonomyItems section').count(), 11);
  await page.selectOption('#taxonomyAxis', 'protocols');
  assert.equal(await page.locator('#taxonomyItems section').count(), 14);
  await page.click('#closeTaxonomy');
  const strategies = await page
    .locator('#strategy option')
    .evaluateAll((options: HTMLOptionElement[]) => options.map(o => o.value).filter(v => v !== 'auto'));
  assert.equal(strategies.length, 13);
  for (const strategy of strategies) {
    await page.selectOption('#strategy', strategy);
    await estimate(page);
    assert.ok(await page.isEnabled('#start'));
    assert.match(await page.innerText('#instances'), /エージェント/);
    assert.ok((await page.locator('.member-badge').count()) >= (strategy === 'single' ? 1 : 2), strategy);
    const owners = await page
      .locator('#nodes [data-instance]')
      .evaluateAll(items => items.map(item => item.dataset.instance));
    assert.equal(new Set(owners).size, owners.length, strategy);
    assert.equal(owners.length, Number(expectValue((await page.innerText('#instances')).match(/(\d+) 個体/))[1]));
    if (strategy === 'market') {
      assert.equal(await page.locator('#nodes [data-role="Manager"]').count(), 2);
      assert.deepEqual(await page.locator('#nodes [data-role="Manager"] .node-behavior').allTextContents(), [
        '担当　設計',
        '担当　統合'
      ]);
    }
    assert.ok(
      await page.evaluate(() =>
        [...document.querySelectorAll<SVGPathElement>('.wire')].every(
          w => w.getTotalLength() > 0 && !w.getAttribute('d')!.includes('NaN')
        )
      ),
      strategy
    );
    if (['market', 'hierarchical', 'single'].includes(strategy)) {
      for (const width of [1440, 390]) {
        await page.setViewportSize({width, height: 3600});
        const covered = await page.evaluate(async () => {
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          return [...document.querySelectorAll('.wire-hit')]
            .filter(hit => {
              const box = hit.getBoundingClientRect();
              return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) !== hit;
            })
            .map(hit => hit.id);
        });
        assert.deepEqual(covered, [], strategy + ' ' + width);
      }
      await page.setViewportSize({width: 1280, height: 720});
    }
  }
});

test('管制画面から同じ文章の計測を全構成で開始し、結果と合流記録を確認できます', async t => {
  const {base, page, runtime} = await dashboard(t, {pace: 0});
  await page.goto(base);
  await estimate(page);
  await page.fill('#mission', '文章の文字数と頻出語を調べてください。\n原文：red blue red');
  await estimate(page);
  const strategies = await page
    .locator('#strategy option')
    .evaluateAll((options: HTMLOptionElement[]) => options.map(o => o.value).filter(v => v !== 'auto'));
  const ids = new Set();
  for (const strategy of strategies) {
    await page.selectOption('#strategy', strategy);
    await estimate(page);
    assert.ok(await page.isEnabled('#start'), strategy);
    await page.click('#start');
    await page.locator('#streamState').filter({hasText: '完了'}).waitFor();
    const id = await page.evaluate(() => sessionStorage.getItem('selectedRun'));
    assert.ok(!ids.has(id));
    ids.add(id);
    assert.ok(id != null);
    const {state, events} = runtime.read(id);
    assert.equal(state.plan.resolved, strategy);
    assert.equal(state.status, 'completed', strategy);
    assert.equal(state.cost, 0);
    // The stream can finish before answer.json has rendered.
    await page.locator('#result .answer-summary').waitFor();
    assert.match(await page.innerText('#result'), /12 文字/);
    if (!['hierarchical', 'single'].includes(strategy)) {
      assert.ok(events.some(e => e.type === 'coordination'));
      await page.click('#coordination summary');
      assert.match(await page.innerText('#coordination'), /編成ごとの合流確認/);
      assert.match(await page.innerText('#coordination'), /T2.*T3.*T4/);
      await page.click('#coordination summary');
    }
  }
  assert.equal(ids.size, 13);
});

test('カード・監査・再生で推論量の変更と呼び出し時点を区別する', async t => {
  let n = 0;
  const {base, page, runtime} = await dashboard(t, {
    runner: async () => [{name: '保存を確認', target: 'T3', ok: ++n === 2}]
  });
  await page.goto(base);
  await estimate(page);
  const line = page.locator('#node-data .effort-line');
  const planned = await line.locator('.generation-model').innerText();
  assert.ok(planned && planned !== '未割当');
  assert.match(await line.innerText(), /effort none/);
  assert.match(await line.innerText(), /予定/);
  assert.equal(await page.locator('.effort-line:visible').count(), 3);
  await page.click('#node-lead [data-step=merge]');
  assert.match(await page.innerText('#node-lead .effort-line'), /effort none/);
  await page.click('#node-lead [data-step=lead]');
  assert.match(await page.innerText('#node-lead .effort-line'), /effort low/);
  await page.click('#start');
  await page.locator('#observerSummary[data-decision=complete]').waitFor();
  const {events} = runtime.read(runtime.list()[0].id);
  const change = events.find(e => e.type === 'effort_change');
  assert.match(await line.innerText(), /none → low/);
  assert.match(await line.innerText(), /指定済み/);
  assert.match(await page.innerText('#node-ui .effort-line'), /effort none/);
  assert.match(await page.innerText('#effortSummary'), /T3 · effort none → low/);
  await page.click('#effortSummary button');
  assert.equal(await page.locator('.call-detail').count(), 2);
  assert.match(await page.innerText('.effort-panel'), /反復 2 · effort low/);
  assert.match(await page.innerText('.effort-panel'), /保存を確認/);
  await page.locator('.call-detail .jump').last().click();
  assert.match(await page.innerText('#node-data .decision-line'), /System 1[\s\S]*判定済み/);
  assert.equal(await line.locator('.generation-model').innerText(), planned);
  assert.match(await line.innerText(), /System 2/);
  assert.doesNotMatch(await line.innerText(), /low/);
  assert.equal(await page.locator('.call-detail').count(), 1);
  assert.equal(await page.locator('#observerSummary:visible').count(), 0);
  assert.equal(await page.locator('#effortSummary:visible').count(), 0);
  await page.click('#follow');
  assert.ok(change);
  await page.click('#row-' + change.seq);
  assert.match(await line.innerText(), /予定/);
  assert.match(await line.innerText(), /none → low/);
  assert.match(await page.innerText('#observerMessage'), /T3 effort none → low/);
  await page.click('#observerSummary');
  assert.match(await page.innerText('#details'), /編成の確認と監査/);
  assert.equal(await page.locator('.observation').count(), 1);
  await page.click('#follow');
  assert.equal(await page.locator('.observation').count(), 2);
  for (const width of [1510, 1024, 768, 390]) {
    await page.setViewportSize({width, height: 850});
    assert.ok(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <= innerWidth &&
          [...document.querySelectorAll('.effort-line:not([hidden]),.decision-line:not([hidden])')].every(
            e => e.scrollWidth <= e.clientWidth
          )
      ),
      width + 'px'
    );
  }
});
