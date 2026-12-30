import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {createServer} from 'node:http';
import test from 'node:test';
import type {Page} from 'playwright';
import {chromium} from 'playwright';
import {loadProvider} from '../../src/models/provider.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {createDashboard} from '../../src/server/server.ts';
import {adjustment, counter} from '../fixtures/artifact-fixture.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {providerWithMissingDueDate} from '../fixtures/bilingual-fixture.ts';
import {confirmOnlyRun} from '../fixtures/dashboard.ts';
import {listen} from '../fixtures/http.ts';
import {decisionResponse, fakeProvider, generationRequest, generationReply} from '../fixtures/research-fixture.ts';

test('モデル一覧の更新中に実行と再開が重なっても、最初の要求だけを処理します', {timeout: 10000}, async t => {
  const {provider, chats} = await fakeProvider(undefined, {
    T1: {technical: '数え方を確認します。', user: '空白に注意します。'},
    T4: {note: '集計結果を確認します。'},
    T2: {
      name: '文字数',
      hypothesis: '空白を含めます。',
      command: `jq '{columns:["文字数"],rows:[.texts[] | [length]]}' input.json`
    }
  });
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const base = await listen(createDashboard(r), t);
  const post = (path: string, data: object) =>
    fetch(base + '/api/runs' + path, {
      method: 'POST',
      headers: {'X-Friday': '1', 'Content-Type': 'application/json'},
      body: JSON.stringify(data)
    });
  const input = {
    mission: '文章の文字数を調べて考察してください。\n原文：red blue',
    iterations: 1,
    budget: 100000,
    live: true,
    confirm: true
  };
  const refresh = provider.refresh;
  const holdRefresh = () => {
    const entered = Promise.withResolvers<void>(),
      gate = Promise.withResolvers<void>();
    provider.refresh = async () => {
      provider.refresh = refresh;
      entered.resolve();
      await gate.promise;
      return provider.catalog;
    };
    return {entered: entered.promise, release: gate.resolve};
  };
  const starting = holdRefresh();
  const first = post('', input);
  await starting.entered;
  const duplicate = await post('', input);
  starting.release();
  const response = await first;
  const {id} = await response.json();
  const state = await r.wait(id);
  assert.equal(duplicate.status, 409);
  assert.equal(response.status, 201);
  assert.equal(state.status, 'completed');
  assert.equal(r.list().length, 1);
  assert.equal(chats.filter(c => c.task === 'T1').length, 1);
  assert.equal((await post('', {...input, confirm: false})).status, 400);
  provider.refresh = async () => {
    throw Error('モデル一覧を更新できません。');
  };
  assert.equal((await post('', input)).status, 400);
  assert.equal(r.list().length, 1);

  const next = r.start(input);
  r.control(next, 'pause');
  assert.equal((await r.wait(next)).status, 'paused');
  const resuming = holdRefresh();
  const path = '/' + next + '/control';
  const resume = post(path, {action: 'resume'});
  await resuming.entered;
  const again = await post(path, {action: 'resume'});
  const other = await post('', input);
  resuming.release();
  const result = await resume;
  assert.equal((await r.wait(next)).status, 'completed');
  assert.equal(again.status, 409);
  assert.equal(other.status, 409);
  assert.equal(result.status, 200);
  assert.equal(r.list().length, 2);
  assert.equal(r.read(next).events.filter(e => e.type === 'resume').length, 1);
});

test('OpenAI の HTTP 通信をローカルで模擬し並列実行・使用量記録・ブラウザ検証', async t => {
  const calls: {model: string; auth?: string; path?: string}[] = [];
  const arrivals = new Set(),
    both = Promise.withResolvers<void>();
  let serialized = false,
    guide;
  const model = 'gpt-6.2-sol';
  const replies = [counter.T1, counter.T2, counter.T3, counter.T4, {note: '査読結果です。'}, adjustment];
  const url = await listen(
    createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      const msg = body.input ?? body.messages[0].content;
      const {schema, name} = body.text?.format ?? body.response_format.json_schema;
      const index = schema.properties.edits
        ? 5
        : (({friday_T1: 0, friday_T2: 1, friday_T3: 2, friday_T4: 3} as Record<string, number>)[name] ?? 4);
      calls.push({model: body.model, auth: req.headers.authorization, path: req.url});
      // Check actual HTTP arrivals as well as the scheduler's start events.
      // A serialized transport must not pass just because two jobs were queued.
      if (index === 1 || index === 2) {
        arrivals.add(index);
        if (arrivals.size === 2) both.resolve();
        const timer = setTimeout(() => {
          serialized = true;
          both.resolve();
        }, 2000);
        await both.promise;
        clearTimeout(timer);
      }
      if (index === 3) guide ??= msg;
      res.end(await generationReply(req.url!, replies[index], 50, 25).text());
    }),
    t
  );
  const provider = await loadProvider(
    () => 'local-test',
    async (target, init) => {
      const {origin, pathname} = new URL(target);
      assert.equal(origin, 'https://api.openai.com');
      if (pathname === '/v1/models') return Response.json({data: [{id: model}]});
      return fetch(url + pathname, init);
    }
  );
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const s = await r.wait(r.start({model, live: true}));
  assert.equal(s.status, 'completed');
  assert.equal(serialized, false);
  assert.equal(arrivals.size, 2);
  assert.ok(guide != null);
  assert.match(guide, /記録計/);
  assert.match(guide, /"checks":\["来場者数を保存します"\]/);
  assert.match(guide, /査読結果です/);
  assert.equal(s.cost, 10 * (50 * 2 + 25 * 10));
  assert.equal(calls.length, 10);
  assert.ok(s.qualityHistory);
  assert.deepEqual(
    s.qualityHistory.map(item => item.cost),
    [4 * (50 * 2 + 25 * 10)]
  );
  assert.ok(s.qualityHistory.every(item => item.accepted));
  assert.ok(r.textFiles(s.id, 1, 1)['review.json']);
  for (const call of calls) {
    assert.equal(call.model, model);
    assert.equal(call.auth, 'Bearer local-test');
    assert.match(call.path ?? '', /^\/v1\/(?:chat\/completions|responses)$/);
  }
  assert.match(r.textFiles(s.id, 1, 1)['artifact.txt'], /来場者数/);
  assert.equal(r.textFiles(s.id, 1, 1)['artifact.txt'], counter.T2.content);
  assert.equal(
    r.textFiles(s.id, 1, s.iteration)['artifact.txt'],
    counter.T2.content.replace('</style>', adjustment.edits[0].after)
  );
  assert.doesNotMatch(JSON.stringify(r.read(s.id)), /local-test/);
});

// Two isolated checks can each need a 15 s launch and an 18 s preview.
// Reserve 30 s more for the dashboard, replay and offline download in
// this test only. Each browser action keeps its own deadline.
test('管制画面から実行、介入、再生、再接続、監査、生成アプリの起動', {timeout: 96000}, async t => {
  const provider = await providerWithMissingDueDate();
  // Pause while the first design is still being generated. Otherwise the
  // viewport and click timing can consume the deliberately broken T2 reply
  // before the new revision, and the retry assertion becomes nondeterministic.
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const retrying = Promise.withResolvers<void>();
  const correction = Promise.withResolvers<void>();
  const complete = provider.complete!.bind(provider);
  let firstDesign = true;
  let attempts = 0;
  provider.complete = async req => {
    if (firstDesign && req.task === 'T1') {
      firstDesign = false;
      entered.resolve();
      await gate.promise;
    }
    if (req.task === 'T2' && ++attempts === 2) {
      retrying.resolve();
      await correction.promise;
    }
    return complete(req);
  };
  t.after(() => gate.resolve());
  t.after(() => correction.resolve());
  const r = new Runtime({dir: ':memory:', pace: 0, provider});
  t.after(() => r.close());
  const base = await listen(createDashboard(r), t);
  const browser = await chromium.launch({chromiumSandbox: true});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  for (const path of ['/.env', '/.friday/runs.sqlite', '/config/openai.json', '/web/app.ts', '/src/server/server.ts']) {
    assert.equal((await fetch(base + path)).status, 404);
  }
  assert.equal(
    (await fetch(base + '/api/runs', {method: 'POST', headers: {origin: 'https://outside.invalid'}})).status,
    403
  );
  await page.goto(base);
  await page.locator('#plan:enabled').waitFor();
  await page.fill('#mission', '日英対応のタスク管理アプリを作成してください。');
  await page.fill('#budget', '1');
  await page.click('#settings summary');
  await page.fill('#iterations', '2');
  await page.click('#settings summary');
  await page.click('#plan');
  await page.click('#start');
  await page.click('#confirmRun');
  await entered.promise;
  const pauseAccepted = page.waitForResponse(r => r.url().endsWith('/control') && r.request().method() === 'POST');
  await page.click('#pause');
  assert.ok((await pauseAccepted).ok());
  gate.resolve();
  await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('#resume')!.disabled);
  await page.fill('#message', 'タスクに期限を追加');
  await page.click('#steer');
  await page.locator('.event').filter({hasText: '期限を追加'}).waitFor();
  await page.click('#resume');
  const id = r.list()[0].id;
  // The first browser check must trigger a visible retry before the
  // provider returns the corrected app for the second check.
  try {
    await retrying.promise;
    await page.locator('#log .event').filter({hasText: /RETRY/}).first().waitFor();
  } finally {
    correction.resolve();
  }
  assert.equal((await r.wait(id)).status, 'completed');
  await page.locator('#result a').first().waitFor();
  const {state, events} = r.read(id);
  assert.equal(state.rev, 2);
  assert.ok(events[0].definition);
  assert.equal(events[0].definition.config.budget, state.plan.config.budget);
  assert.equal(state.iteration, 2);
  assert.equal(state.reports.length, 13);
  assert.ok(state.reports.every(x => x.ok));
  assert.deepEqual(expectValue(events.find(e => e.type === 'retry')).targets, ['T2']);
  const href = await page.locator('#download').getAttribute('href');
  const audit = await (await fetch(base + href)).json();
  assert.deepEqual(audit.events, events);
  assert.equal(await page.locator('#completed').innerText(), state.plan.tasks.length + '/' + state.plan.tasks.length);
  assert.ok(events.some(e => e.type === 'role_joined' && e.task === 'A1'));
  assert.match(await page.innerText('#node-advisor .joined-badge'), /途中参加/);
  const image = page.locator('#node-output img');
  await image.waitFor();
  await page.waitForFunction(() => document.querySelector<HTMLImageElement>('#node-output img')?.naturalWidth === 1024);
  const captured = await fetch(base + (await image.getAttribute('src')));
  assert.equal(captured.headers.get('content-type'), 'image/png');
  assert.deepEqual([...new Uint8Array(await captured.arrayBuffer()).slice(0, 4)], [137, 80, 78, 71]);
  assert.equal(await page.locator('#node-ui img').count(), 0);
  await page.locator('#hit-data-lead').click();
  assert.match(await page.locator('.transfer-detail').innerText(), /WRITE · E\d+ T3/);
  await page.waitForFunction(() => document.querySelector('#details pre')?.textContent.includes('期限、優先度'));
  assert.match(
    expectValue(await page.locator('#details .artifact a').first().getAttribute('href')),
    /\/2\/1\/criteria.json$/
  );
  await page.locator('#hit-ui-lead').press('Space');
  assert.match(
    expectValue(await page.locator('#details .artifact a').first().getAttribute('href')),
    /\/2\/2\/artifact.txt$/
  );
  await page.waitForFunction(() => document.querySelector('#details pre')?.textContent.includes('<!doctype html>'));
  assert.equal(await page.locator('#details iframe,#details script').count(), 0);
  await page.locator('.event').last().click();
  assert.equal(await page.locator('#cost').innerText(), '$' + (events[0].total / 1e6).toFixed(6));
  assert.equal(await page.locator('.full-artifact').count(), 0);
  await page.click('#reset');
  assert.equal(await page.locator('#position').inputValue(), '0');
  await page.click('#step');
  assert.equal(await page.locator('#position').inputValue(), '1');
  await page.selectOption('#speed', '4');
  await page.click('#play');
  await page.waitForFunction(() => Number(document.querySelector<HTMLInputElement>('#position')!.value) > 2);
  await page.click('#play');
  await page.click('#follow');
  await page.reload();
  await page.locator('#result a').first().waitFor();
  assert.equal(await page.locator('.event').count(), events.length);
  assert.equal(r.state(id).seq, state.seq);
  for (const width of [1550, 1280, 910, 768, 390]) {
    await page.setViewportSize({width, height: 820});
    assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true);
    await page.evaluate(
      () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    );
    const gaps = await page.evaluate(() =>
      [...document.querySelectorAll<SVGPathElement>('.wire')]
        .filter(w => {
          const [a, b] = w.id.slice(5).split('-');
          const g = document.querySelector('#graph')!.getBoundingClientRect();
          const aligned = (id: string, p: DOMPoint) => {
            const r = document.getElementById('node-' + id)!.getBoundingClientRect();
            const x = p.x + g.left,
              y = p.y + g.top;
            return (
              x >= r.left - 1 &&
              x <= r.right + 1 &&
              y >= r.top - 1 &&
              y <= r.bottom + 1 &&
              Math.min(Math.abs(x - r.left), Math.abs(x - r.right), Math.abs(y - r.top), Math.abs(y - r.bottom)) <= 1
            );
          };
          return !aligned(a, w.getPointAtLength(0)) || !aligned(b, w.getPointAtLength(w.getTotalLength()));
        })
        .map(w => w.id)
    );
    assert.deepEqual(gaps, [], 'wire endpoints at ' + width);
  }
  const directory = mkdtempSync(join(tmpdir(), 'friday-standalone-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const download = page.waitForEvent('download');
  await page.locator('#result a[href$="result.html"]').first().click();
  const file = await download;
  assert.equal(file.suggestedFilename(), 'result.html');
  const path = join(directory, 'result.html');
  await file.saveAs(path);
  await page.context().setOffline(true);
  await page.goto(pathToFileURL(path).href);
  await page.click('#en');
  await page.fill('#title', 'New task');
  await page.fill('#due', '2027-01-31');
  await page.click('#submit');
  assert.match(await page.innerText('#list'), /New task[\s\S]*2027-01-31/);
  assert.deepEqual(errors, []);
});

test('キーだけで候補を取得し、命題だけで管制画面から担当別に実行', async t => {
  async function estimate(page: Page) {
    await page.click('#plan');
    await page.locator('#showBudget:enabled').waitFor();
    assert.equal(await page.locator('dialog[open]').count(), 0);
  }
  const replies: Record<string, object> = {
    VERIFIER: {note: '操作の検査結果を要件と照合しました。'},
    OBSERVER: {note: '操作を確認します。', priority: 'default'},
    REPORTER: {note: '検査を確認しました。', document: ''},
    ...counter,
    Q1: {note: '技術査読です。'},
    U1: {note: '利用者視点の所見です。'}
  };
  const calls: [string, string][] = [],
    estimates: [string, string][] = [];
  let listed = 0;
  const provider = await loadProvider(
    () => 'fake-no-network',
    async (url, init) => {
      if (url.endsWith('/models')) {
        listed++;
        return Response.json({data: [{id: 'gpt-6-luna'}, {id: 'gpt-6.2-sol'}, {id: 'gpt-image-1'}]});
      }
      if (url.endsWith('/decisions')) return Response.json(decisionResponse());
      const {model, task, schema, effort} = generationRequest(init);
      assert.equal(
        effort,
        ['ESTIMATE', 'T1', 'T4', 'Q1', 'U1', 'VERIFIER', 'OBSERVER', 'REPORTER'].includes(task) ? 'high' : 'low'
      );
      (task === 'ESTIMATE' ? estimates : calls).push([task, model]);
      const reply =
        task === 'ESTIMATE'
          ? {
              strategy: schema.properties.strategy.enum[0],
              difficulty: 'standard',
              workMinutes: 26,
              timeReason: '試験を含めた所要時間です。',
              repairPercent: 100,
              reason: '成果物を分けて担当します。',
              budgetReason: '統合を見込みます。'
            }
          : task === 'T2' && schema.properties.edits
            ? adjustment
            : replies[task];
      return generationReply(url, reply, 150, 40, 50);
    }
  );
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const base = await listen(createDashboard(r), t);
  const browser = await chromium.launch({chromiumSandbox: true});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(12000);
  await page.goto(base);
  await estimate(page);
  await page.locator('.node').first().waitFor();
  assert.equal(await page.locator('#engine').inputValue(), 'live');
  assert.equal(await page.locator('#settings').evaluate((d: HTMLDetailsElement) => d.open), false);
  assert.equal(await page.locator('#start').innerText(), '実行');
  assert.equal(await page.innerText('#provider'), '');
  await page.click('#catalogButton');
  assert.match(await page.locator('#availability').innerText(), /取得 3 件/);
  await page.click('#refreshCatalog');
  await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('#refreshCatalog')!.disabled);
  await page.click('#closeCatalog');
  assert.equal(listed, 2);
  assert.equal(estimates.length, 1);
  assert.equal(calls.length, 0);
  for (const [mode, count] of [
    ['swarm', 8],
    ['federated', 8],
    ['hierarchical', 8],
    ['auto', 8]
  ] as const) {
    await page.selectOption('#strategy', mode);
    await estimate(page);
    await page.waitForFunction(
      ([mode, count]) =>
        document.querySelector('#strategyName')!.textContent.startsWith(mode.toUpperCase()) &&
        document.querySelectorAll('.node').length === count,
      [mode, count] as [string, number]
    );
    assert.ok(await page.locator('#start').isEnabled());
  }
  assert.match(await page.locator('#node-lead').innerText(), /System 2/);
  assert.match(await page.locator('#node-data').innerText(), /System 1/);
  assert.match(await page.locator('#node-data .effort-line').innerText(), /System 2/);
  assert.match(await page.innerText('#missionHint'), /Researcher なし/);
  const suggested = await page.locator('#budget').inputValue();
  await page.click('#showBudget');
  assert.match(await page.locator('#breakdown').innerText(), /修正・再統合/);
  assert.match(await page.locator('#breakdown').innerText(), /Decisions API · gpt-6-luna/);
  await page.click('#closeBudget');
  await page.fill('#mission', '緊急の優先度で絞り込めるタスク管理');
  await estimate(page);
  await page.waitForFunction(
    value => Number(document.querySelector<HTMLInputElement>('#budget')!.value) > Number(value),
    suggested
  );
  await page.fill('#budget', '0.123456');
  await page.fill('#mission', '既存のタスク管理アプリに優先度の絞り込みだけを追加');
  await estimate(page);
  await page.waitForFunction(
    () =>
      document.querySelector<HTMLElement>('#node-ui')?.dataset.instance === 'author' &&
      document.querySelector<HTMLElement>('#node-data')?.dataset.instance === 'cases' &&
      document.querySelector('#node-ui .node-title')!.textContent === 'Worker / 専門実行担当'
  );
  assert.equal(await page.locator('#budget').inputValue(), '0.123456');
  await page.click('#start');
  await page.locator('#runDialog[open]').waitFor();
  assert.equal(await page.innerText('#runEstimate'), await page.innerText('#forecast .forecast-total b'));
  assert.equal(await page.innerText('#runForecast'), await page.innerText('#forecast .forecast-plot'));
  assert.equal(await page.innerText('#runBudget'), '$0.123456');
  assert.match(await page.innerText('#runTerms'), /推奨上限/);
  assert.equal(await page.evaluate(() => document.activeElement!.id), 'cancelRun');
  await page.keyboard.press('Escape');
  assert.ok(await page.isHidden('#runDialog'));
  assert.equal(r.list().length, 0);
  await page.click('#autoBudget');
  await estimate(page);
  await page.waitForFunction(
    value =>
      Number(document.querySelector<HTMLInputElement>('#budget')!.value) > 0 &&
      Number(document.querySelector<HTMLInputElement>('#budget')!.value) < Number(value),
    suggested
  );
  assert.equal(calls.length, 0);
  await page.fill('#mission', '個人用のタスク管理ツールを作成してください。');
  await page.setInputFiles('#files', {
    name: '仕様.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('画面の配色は緑')
  });
  await estimate(page);
  await page.click('#start');
  await page.locator('#runDialog[open]').waitFor();
  assert.match(await page.innerText('#runDestination'), /api.openai.com.*仕様.md/);
  assert.match(await page.innerText('#runWarning'), /料金が発生/);
  assert.match(await page.innerText('#runDecisions'), /Decisions API の判定 8 回分/);
  assert.equal(await page.innerText('#runBudget'), '$' + Number(await page.inputValue('#budget')).toFixed(6));
  assert.ok((await page.innerText('#reason')).includes(await page.innerText('#runEstimate')));
  await page.click('#cancelRun');
  assert.equal(calls.length, 0);
  assert.equal(r.list().length, 0);
  const noConfirm = await fetch(base + '/api/runs', {
    method: 'POST',
    headers: {'X-Friday': '1', 'Content-Type': 'application/json'},
    body: JSON.stringify({live: true})
  });
  assert.equal(noConfirm.status, 400);
  assert.equal(calls.length, 0);
  await page.click('#start');
  // The run itself verifies the app twice in separate browsers. Wait for
  // that work before timing the display of the completed result.
  const state = await confirmOnlyRun(page, base, r);
  await page.locator('#result a').first().waitFor();
  assert.equal(state.plan.config.budgetMode, 'auto');
  assert.equal(state.plan.config.budget, Math.round(Number(await page.locator('#budget').inputValue()) * 1e6));
  const started = r.read(state.id).events.filter(e => e.type === 'start');
  assert.equal(
    state.status,
    'completed',
    r
      .read(state.id)
      .events.slice(-9)
      .map(e => e.type + ' ' + e.text)
      .join('\n')
  );
  assert.deepEqual(
    started.map(e => e.task),
    ['T1', 'T2', 'T3', 'Q1', 'U1', 'T4', 'T5', 'T2', 'Q1', 'U1', 'T4', 'T5']
  );
  assert.ok(
    r
      .read(state.id)
      .events.filter(e => e.type === 'finish' && e.task === 'T5')
      .every(e => e.reserved === 0)
  );
  for (const e of started) assert.equal(e.system, e.task === 'T5' ? undefined : 'system2');
  assert.deepEqual(Object.fromEntries(calls), {
    T1: 'gpt-6.2-sol',
    T2: 'gpt-6.2-sol',
    T3: 'gpt-6.2-sol',
    Q1: 'gpt-6.2-sol',
    U1: 'gpt-6.2-sol',
    T4: 'gpt-6.2-sol',
    VERIFIER: 'gpt-6.2-sol',
    OBSERVER: 'gpt-6.2-sol',
    REPORTER: 'gpt-6.2-sol'
  });
  await page.click('#catalogButton');
  await page.locator('#catalog[open]').waitFor();
  assert.equal(await page.locator('#statistics tr').count(), 26);
  assert.ok(await page.locator('#statistics tr').filter({hasText: 'Responses API'}).count());
  assert.equal(await page.locator('#statistics tr').filter({hasText: 'Decisions API'}).count(), 11);
  await page.click('#closeCatalog');
  assert.ok(await page.isDisabled('#plan'));
  assert.match(await page.innerText('#fileHint'), /指定し直し/);
  await page.setInputFiles('#files', {
    name: '仕様.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('画面の配色は緑')
  });
  await estimate(page);
  await page.getByText(/選択時の実績/).waitFor();
  assert.equal(calls.length, 13);
  const json = await (await fetch(base + '/api/info')).text();
  assert.doesNotMatch(json, /fake-no-network/);
});
