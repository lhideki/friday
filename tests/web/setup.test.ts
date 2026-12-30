import assert from 'node:assert/strict';
import test from 'node:test';
import type {Page, Request} from 'playwright';
import {counter} from '../fixtures/artifact-fixture.ts';
import {confirmOnlyRun, dashboard, estimate} from '../fixtures/dashboard.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';
import {useLocalData} from '../fixtures/local-data.ts';

useLocalData();

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
test('途中参加の許可を切り替え、Single の選択で無効化し、複数編成の履歴に設定を残します', async t => {
  const {base, page, runtime} = await dashboard(t, {pace: 0});
  await page.goto(base);
  await page.locator('#plan:enabled').waitFor();
  assert.match(await page.innerText('#provider'), /task key:set/);
  assert.doesNotMatch(await page.innerText('#provider'), /\.env|OPENAI_API_KEY/);
  assert.equal(await page.textContent('#autoStrategy'), 'Auto(自動選択)');
  const joins = page.locator('#allowJoins');
  assert.equal(await joins.isChecked(), true);
  await page.selectOption('#strategy', 'single');
  assert.equal(await joins.isChecked(), false);
  assert.equal(await joins.isDisabled(), true);
  assert.ok(await page.isVisible('#joinHint'));
  assert.equal(await page.textContent('#joinHint'), '(Single では無効です)');
  await page.selectOption('#strategy', 'hierarchical');
  assert.equal(await joins.isChecked(), true);
  await estimate(page);
  await joins.uncheck();
  assert.equal(await page.isEnabled('#start'), true);
  assert.equal(await page.innerText('#start'), '推定して実行');
  await page.selectOption('#strategy', 'single');
  await page.selectOption('#strategy', 'hierarchical');
  assert.equal(await joins.isChecked(), false);
  assert.equal(await joins.isDisabled(), false);
  await estimate(page);
  await page.click('#start');
  await page.locator('#streamState').filter({hasText: '完了'}).waitFor();
  const [{id}] = runtime.list();
  assert.equal(runtime.state(id).plan.config.allowJoins, false);
  assert.ok(!runtime.read(id).events.some(e => e.review));
  await page.selectOption('#history', '');
  await page.locator('#plan:enabled').waitFor();
  assert.equal(await joins.isChecked(), true);
  await page.selectOption('#history', id);
  await page.locator('#showBudget:enabled').waitFor();
  assert.equal(await joins.isChecked(), false);
  await page.click('#node-observer .node-select');
  assert.doesNotMatch(await page.innerText('#details'), /Advisor の参加を検討/);
});

test('Auto が Single を推定した場合も参加を禁止し、その推定を再課金せず実行します', async t => {
  const {provider, chats} = await fakeProvider(undefined, {
    ESTIMATE: {
      strategy: 'single',
      difficulty: 'complex',
      workMinutes: 80,
      timeReason: '成果物の反復検証を見込みます。',
      repairPercent: 100,
      reason: '順に作業します。',
      budgetReason: '統合の余裕を見込みます。'
    },
    T1: {...counter.T1, support: 'Advisor'}
  });
  const {base, page, runtime} = await dashboard(t, {provider, pace: 0});
  await page.goto(base);
  await page.locator('#plan:enabled').waitFor();
  await estimate(page);
  assert.equal(await page.inputValue('#strategy'), 'auto');
  assert.match(await page.innerText('#strategyName'), /AUTO → SINGLE/);
  assert.equal(await page.getAttribute('#seconds', 'placeholder'), '自動(9900秒)');
  await page.click('#showBudget');
  assert.match(await page.innerText('#breakdown'), /難易度 複雑.*80 分.*165 分.*反復検証/);
  await page.click('#closeBudget');
  assert.equal(await page.isDisabled('#allowJoins'), true);
  assert.equal(await page.isChecked('#allowJoins'), false);
  for (const width of [320, 1280]) {
    await page.setViewportSize({width, height: 900});
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  await page.click('#start');
  await page.locator('#runDialog[open]').waitFor();
  assert.match(await page.innerText('#runTerms'), /役割の途中参加なし/);
  assert.match(await page.innerText('#runTerms'), /最大 9900 秒/);
  await page.click('#confirmRun');
  await page.locator('#streamState').filter({hasText: '完了'}).waitFor();
  const [{id}] = runtime.list();
  const {plan: p} = runtime.state(id);
  assert.equal(p.resolved, 'single');
  assert.equal(p.config.seconds, 9900);
  assert.equal(p.config.allowJoins, false);
  assert.equal(chats.filter(c => c.task === 'ESTIMATE').length, 1);
  assert.ok(chats.filter(c => /^T[123]$/.test(c.task)).every(c => !c.schema.properties.support));
  assert.ok(!runtime.read(id).events.some(e => e.review || e.type === 'role_joined'));
  assert.equal(await page.isDisabled('#allowJoins'), true);
  await page.selectOption('#strategy', 'hierarchical');
  assert.equal(await page.isChecked('#allowJoins'), true);
  await page.selectOption('#strategy', 'single');
  await page.fill('#mission', 'Web 検索してタスク管理ツールを作成してください。');
  await estimate(page);
  await page.click('#start');
  await page.locator('#runDialog[open]').waitFor();
  assert.match(await page.innerText('#runSearch'), /Generalist .*調査を兼務.*最大 1 回/);
  await page.click('#cancelRun');
});

test('LLM で推定しても個体名、設定した上限と実行前の確認を維持します', async t => {
  const {provider, chats, decisions} = await fakeProvider();
  const {base, page, runtime} = await dashboard(t, {provider});
  await page.goto(base);
  await page.locator('#plan:enabled').waitFor();
  await page.click('#settings summary');
  assert.equal(await page.locator('#engine option[value=mock]').count(), 0);
  assert.doesNotMatch(await page.innerText('#provider'), /task key:set/);
  await page.fill('#mission', '検証標本のデータセットで最高性能を目指してください。');
  await page.fill('#budget', '1');
  await estimate(page);
  assert.equal(chats[0].task, 'ESTIMATE');
  assert.equal(await page.innerText('#node-data .node-title'), 'Analyst / 分析担当');
  assert.equal(await page.locator('#node-advisor').count(), 0);
  assert.equal(await page.innerText('#node-ui .node-title'), 'Worker / 専門実行担当');
  await page.click('#node-data .node-select');
  assert.match(await page.innerText('#details'), /個体 ID.*predictor.*cap\.predict[\s\S]*ローカル/);
  await page.click('#taxonomyButton');
  await page.selectOption('#taxonomyAxis', 'roles');
  await page.fill('#taxonomySearch', 'predictor');
  assert.equal(await page.locator('#taxonomyItems section').count(), 1);
  assert.match(await page.innerText('#taxonomyItems'), /Analyst \/ 分析担当[\s\S]*predictor.*T3/);
  await page.click('#closeTaxonomy');
  await page.click('#showBudget');
  assert.match(await page.innerText('#breakdown'), /隔離シェル/);
  await page.click('#closeBudget');
  assert.equal(await page.inputValue('#budget'), '1');
  assert.match(await page.innerText('#modeBadge'), /LIVE/);
  await page.click('#showBudget');
  assert.match(await page.innerText('#breakdown'), /開発用データ/);
  await page.click('#closeBudget');
  await page.click('#start');
  await page.locator('#runDialog[open]').waitFor();
  assert.match(await page.innerText('#runBudget'), /1\.000000/);
  assert.match(await page.innerText('#runTerms'), /収束.*最大 3600 秒.*上限まで追加の推論費/);
  await page.click('#cancelRun');
  await page.fill('#seconds', '86401');
  await page.click('#plan');
  await page
    .locator('#notice')
    .filter({hasText: /時間上限.*86400秒/})
    .waitFor({timeout: 5000});
  assert.ok(await page.isDisabled('#start'));
  assert.equal(chats.length, 1);
  await page.fill('#seconds', '90');
  await estimate(page);
  await page.click('#start');
  await page.locator('#runDialog[open]').waitFor();
  assert.match(await page.innerText('#runTerms'), /収束.*最大 90 秒/);
  await page.click('#cancelRun');
  await page.fill('#seconds', '');
  await page.fill('#iterations', '2');
  await estimate(page);
  await page.click('#start');
  await page.locator('#runDialog[open]').waitFor();
  assert.match(await page.innerText('#runTerms'), /最大 2 反復.*最大 3600 秒/);
  assert.doesNotMatch(await page.innerText('#runTerms'), /収束/);
  await page.click('#cancelRun');
  assert.equal(runtime.list().length, 0);
  assert.deepEqual(
    chats.map(c => c.task),
    ['ESTIMATE', 'ESTIMATE', 'ESTIMATE']
  );
  assert.equal(decisions.length, 3);
});

test('推定ボタンを押したときだけ編成と予算を比較し、入力・IME 変換後は古い判定やエラーを破棄します', async t => {
  const {base, page, runtime} = await dashboard(t);
  let requests = 0;
  page.on('request', request => {
    if (request.url() === base + '/api/plan') requests++;
  });
  await page.goto(base);
  await page.locator('#plan:enabled').waitFor();
  await page.waitForTimeout(350);
  assert.equal(requests, 0);
  assert.equal(await page.inputValue('#budget'), '');
  assert.ok(await page.isEnabled('#start'));
  assert.equal(await page.innerText('#start'), '推定して実行');
  assert.ok(await page.isHidden('#forecast'));
  assert.ok(await page.isHidden('#comparison'));
  await estimate(page);
  assert.equal(requests, 1);
  assert.match(await page.innerText('#comparison summary'), /13 構造を比較.*階層型/);
  await page.click('#comparison summary');
  assert.equal(await page.locator('#comparison tbody tr').count(), 14);
  assert.match(await page.innerText('#comparisonRows'), /初回予約[\s\S]*修正の余裕[\s\S]*単一構成/);
  await page.click('#comparison summary');
  const standard = await page.inputValue('#budget');
  assert.ok(await page.isVisible('#forecast'));
  const price = await page.innerText('#forecast .forecast-total b');
  assert.match(price, /^\$0\.\d{6}$/);
  await page.click('#forecast');
  assert.ok(await page.isVisible('#budgetDialog'));
  assert.ok((await page.innerText('#breakdown')).includes(price));
  await page.click('#closeBudget');
  await page.fill('#budget', '0');
  assert.ok(await page.isEnabled('#start'));
  assert.ok(await page.isHidden('#comparison'));
  assert.equal(requests, 1);
  await estimate(page);
  assert.ok(await page.isVisible('#forecast .forecast-limit'));
  assert.match(await page.innerText('#forecast'), /設定上限を.*上回ります/);
  assert.equal(await page.innerText('#forecast .forecast-total b'), price);
  await page.click('#autoBudget');
  assert.equal(await page.inputValue('#budget'), '');
  assert.ok(await page.isEnabled('#start'));
  await estimate(page);
  assert.ok(await page.isHidden('#forecast .forecast-limit'));
  const mission = page.locator('#mission');
  const set = async (text: string) => {
    await mission.fill(text);
    await estimate(page);
  };
  assert.match(await page.innerText('#strategy option:checked'), /階層型/);
  await mission.fill('  ');
  assert.ok(await page.isHidden('#forecast'));
  assert.equal(await page.inputValue('#budget'), '');
  assert.equal(await page.locator('.node').count(), 0);
  assert.ok(await page.isDisabled('#start'));
  assert.ok(await page.isDisabled('#showBudget'));
  const before = requests;
  await mission.dispatchEvent('compositionstart');
  await mission.fill('複数案を相互レビュー');
  assert.ok(await page.isDisabled('#plan'));
  await page.waitForTimeout(320);
  assert.equal(requests, before);
  await mission.dispatchEvent('compositionend');
  await page.waitForTimeout(350);
  assert.equal(requests, before);
  assert.ok(await page.isEnabled('#plan'));
  assert.ok(await page.isEnabled('#start'));
  assert.equal(await page.innerText('#start'), '推定して実行');
  await estimate(page);
  assert.equal(requests, before + 1);
  assert.match(await page.innerText('#strategy option:checked'), /スウォーム/);
  assert.match(await page.innerText('#budgetHint'), /自動/);
  assert.match(await page.innerText('#forecast'), /予約額/);
  assert.ok(Number(await page.inputValue('#budget')) > 0);
  assert.ok(await page.isEnabled('#start'));
  await page.click('#showBudget');
  assert.match(await page.innerText('#breakdown'), /修正・再統合/);
  await page.click('#closeBudget');
  await set('複数のチームで独立して作業する');
  assert.match(await page.innerText('#strategy option:checked'), /フェデレーション/);
  assert.equal(await page.locator('.node').count(), 8);
  assert.equal(await page.locator('#node-observer').count(), 1);
  await set('在庫管理アプリを作成');
  assert.match(await page.innerText('#strategyName'), /AUTO → HIERARCHICAL/);
  assert.ok(Number(await page.inputValue('#budget')) > 0);
  assert.match(await page.innerText('#missionHint'), /ファイル制作/);
  assert.ok(await page.isEnabled('#start'));
  await set('緊急優先度で絞り込めるタスク管理ツール');
  assert.ok(Number(await page.inputValue('#budget')) > Number(standard));
  assert.ok(await page.isEnabled('#start'));

  for (const status of [200, 400]) {
    const arrived = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>(),
      sent = Promise.withResolvers<void>();
    await page.route(
      '**/api/plan',
      async route => {
        const response = await route.fetch();
        arrived.resolve();
        await release.promise;
        if (status === 400) await route.fulfill({status, json: {error: '古いエラー'}});
        else await route.fulfill({response});
        sent.resolve();
      },
      {times: 1}
    );
    await mission.fill('相互評価でアプリを改善');
    await page.click('#plan');
    await arrived.promise;
    assert.ok(await page.isDisabled('#plan'));
    assert.ok(await page.isDisabled('#start'));
    assert.equal(await page.getAttribute('.setup', 'aria-busy'), 'true');
    assert.match(await page.innerText('#missionHint'), /検算/);
    await set('一般的なタスク管理ツールを作成してください。');
    release.resolve();
    await sent.promise;
    await page.waitForTimeout(80);
    assert.equal(await page.inputValue('#budget'), standard);
    assert.match(await page.innerText('#strategyName'), /HIERARCHICAL/);
    assert.equal(await page.innerText('#notice'), '');
    assert.ok(await page.isEnabled('#start'));
  }
  assert.equal(runtime.list().length, 0);
});

test('添付を選択・取り外し・貼り付け・ドロップした後に明示的に再推定し、送信対象を実行履歴から分離します', async t => {
  const {base, page, runtime} = await dashboard(t);
  await page.goto(base);
  await estimate(page);
  const standard = Number(await page.inputValue('#budget'));
  const attach = async (files: Parameters<Page['setInputFiles']>[1]) => {
    let requested = false;
    const listen = (request: Request) => {
      if (request.url() === base + '/api/plan') requested = true;
    };
    page.on('request', listen);
    await page.setInputFiles('#files', files);
    await page.locator('#plan:enabled').waitFor();
    await page.waitForTimeout(350);
    assert.equal(requested, false);
    assert.ok(await page.isEnabled('#start'));
    assert.equal(await page.innerText('#start'), '推定して実行');
    page.off('request', listen);
    await estimate(page);
  };
  await page.setInputFiles('#files', {name: '秘密.exe', mimeType: 'application/octet-stream', buffer: png});
  assert.match(await page.innerText('#fileError'), /UTF-8/);
  assert.equal(await page.locator('.file-chip').count(), 0);
  await attach({name: '参考.png', mimeType: 'image/png', buffer: png});
  assert.ok(Number(await page.inputValue('#budget')) > standard);
  await page.waitForFunction(() => document.querySelector<HTMLImageElement>('.file-chip img')?.naturalWidth === 1);
  await page.getByRole('button', {name: '参考.png を取り外す'}).click();
  await estimate(page);
  assert.equal(Number(await page.inputValue('#budget')), standard);
  await page.evaluate(
    data => {
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([new Uint8Array(data)], '貼り付け.png', {type: 'image/png'}));
      document
        .getElementById('mission')!
        .dispatchEvent(new ClipboardEvent('paste', {clipboardData, bubbles: true, cancelable: true}));
    },
    [...png]
  );
  await estimate(page);
  assert.equal(await page.locator('.file-chip').count(), 1);
  await page.evaluate(() => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['相互レビュー'], '比較.txt', {type: 'text/plain'}));
    document
      .querySelector('.setup')!
      .dispatchEvent(new DragEvent('drop', {dataTransfer, bubbles: true, cancelable: true}));
  });
  await estimate(page);
  assert.match(await page.innerText('#strategyName'), /SWARM/);
  await page.getByRole('button', {name: '比較.txt を取り外す'}).click();
  await estimate(page);
  await page.fill('#mission', '');
  await attach({
    name: '要件.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('タスク管理アプリに優先度の絞り込みを実装。private-ref-001')
  });
  assert.equal(await page.locator('.file-chip').count(), 2);
  assert.match(await page.innerText('#strategyName'), /HIERARCHICAL/);
  assert.match(await page.innerText('#budgetHint'), /ファイル制作/);
  assert.ok(await page.isEnabled('#start'));
  await page.click('#start');
  await page.locator('#result a').first().waitFor();
  const {id} = runtime.list()[0];
  assert.equal(runtime.state(id).plan.features.operations?.includes('filter'), true);
  assert.equal(runtime.files(id, 1, 2)['result.html'], undefined);
  assert.match(await page.innerText('#result'), /モック/);
  assert.doesNotMatch(JSON.stringify(runtime.read(id)), /private-ref-001|iVBORw0/);
  await page.reload();
  await page.locator('#result a').first().waitFor();
  // The result can render before the saved settings are ready for input.
  await page.locator('.setup:not([inert])').waitFor();
  assert.equal(await page.locator('.file-chip').count(), 2);
  assert.equal(await page.locator('.file-chip img').count(), 0);
  assert.match(await page.innerText('#fileHint'), /指定し直し/);
  assert.ok(await page.isDisabled('#start'));
  await page.fill('#mission', '個人用タスク管理アプリを作成');
  await estimate(page);
  assert.equal(await page.locator('.file-chip').count(), 0);
  assert.ok(await page.isEnabled('#start'));
});

test('生成モデルを指定しても Decisions API の担当と見積もりを示し、実行確認前には推定だけを送信します', async t => {
  const {provider, chats, decisions} = await fakeProvider();
  const {base, page, runtime} = await dashboard(t, {provider, pace: 0});
  await page.goto(base);
  await estimate(page);
  await page.fill('#mission', '一般的なタスク管理ツールを作成してください。追加の査読は不要です。');
  await page.click('#settings summary');
  await page.selectOption('#engine', 'id:gpt-6.2-sol');
  await page.selectOption('#mode', 'uniform');
  await estimate(page);
  await page.click('#start');
  await page.locator('#runDialog[open]').waitFor();
  assert.match(await page.innerText('#runDecisions'), /System 1 · gpt-6-luna.*Decisions API の判定 8 回分/);
  assert.deepEqual(
    chats.map(c => c.task),
    ['ESTIMATE', 'ESTIMATE']
  );
  await page.click('#confirmRun');
  await page.locator('#streamState').filter({hasText: '完了'}).waitFor();
  assert.equal(runtime.list().length, 1);
  assert.equal(decisions.length, 10);
  assert.equal(chats.length, 9);
  assert.deepEqual(
    chats.slice(-3).map(c => c.task),
    ['VERIFIER', 'OBSERVER', 'REPORTER']
  );
  assert.ok(decisions.every(c => c.model === 'gpt-6-luna'));
  assert.ok(chats.every(c => c.model === 'gpt-6.2-sol'));
});

test('編成・予算を変更後、推定して実行の1操作で最新条件の実行確認へ進みます', async t => {
  const {provider, chats} = await fakeProvider();
  const {base, page, runtime} = await dashboard(t, {provider, pace: 0});
  await page.goto(base);
  await page.locator('#plan:enabled').waitFor();
  assert.equal(await page.innerText('#plan'), '推定');
  assert.equal(await page.innerText('#start'), '推定して実行');
  await estimate(page);
  assert.equal(await page.innerText('#start'), '実行');
  const initial = chats.length;
  await page.selectOption('#strategy', 'single');
  await page.fill('#budget', '1');
  await page.waitForTimeout(300);
  assert.equal(chats.length, initial);
  assert.equal(await page.innerText('#start'), '推定して実行');
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({width, height: 900});
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  if (process.env.FR_SETUP_SCREENSHOT) await page.screenshot({path: process.env.FR_SETUP_SCREENSHOT});
  await page.click('#start');
  await page.locator('#runDialog[open]').waitFor();
  assert.equal(runtime.list().length, 0);
  assert.match(await page.innerText('#runBudget'), /1\.000000/);
  assert.match(await page.innerText('#runTerms'), /役割の途中参加なし/);
  assert.equal(chats.filter(c => c.task === 'ESTIMATE').length, 2);
  await page.click('#cancelRun');
  assert.equal(runtime.list().length, 0);
  await page.click('#start');
  await page.locator('#runDialog[open]').waitFor();
  assert.equal(chats.filter(c => c.task === 'ESTIMATE').length, 2);
  const run = await confirmOnlyRun(page, base, runtime);
  assert.equal(run.status, 'completed');
  await page.locator('#streamState').filter({hasText: '完了'}).waitFor();
  assert.equal(run.plan.resolved, 'single');
  assert.equal(run.plan.config.budget, 1000000);
});
