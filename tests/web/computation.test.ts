import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {confirmOnlyRun, dashboard, estimate} from '../fixtures/dashboard.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';
import {useLocalData} from '../fixtures/local-data.ts';

useLocalData();

test('添付表の指定列から作った棒グラフと保存する CSV が全行で一致します', async t => {
  const {provider} = await fakeProvider(undefined, {
    T1: {technical: '単位を確認します。', user: '表示を確認します。'},
    T2: {
      name: '集計表',
      hypothesis: '列を選びます。',
      command: 'jq \'{columns:["分類","回数","時間(分)"],rows:[.tables[0].rows[] | [.[0],1,.[1]]]}\' input.json'
    },
    T4: {note: '原表を確認してください。'}
  });
  const {base, page} = await dashboard(t, {provider, pace: 0});
  await page.goto(base);
  await page.locator('#plan:enabled').waitFor();
  await page.fill(
    '#mission',
    '添付表を集計し、分類別の時間を比べる棒グラフを作成してください。列は順に「分類」「回数」「時間(分)」です。'
  );
  await page.setInputFiles('#files', {
    name: 'sample.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('group,minutes\n甲,0\n乙,13\n丙,4\n')
  });
  await page
    .locator('#attachments')
    .getByText(/sample\.csv/)
    .first()
    .waitFor();
  await page.fill('#budget', '1');
  await estimate(page);
  await page.click('#start');
  await page.click('#confirmRun');
  await page.locator('#result .answer-table').waitFor({timeout: 20000});
  await page.click('#reportSummary');
  const content = page.locator('#reportContent');
  assert.match(await content.innerText(), /再実行で確認できるのは再現性/);
  assert.match(await content.innerText(), /独立した検算/);
  const chart = content.locator('.comparison');
  assert.equal(await chart.locator('figcaption').innerText(), '分類別の時間(分)');
  assert.deepEqual(
    await chart
      .locator('meter')
      .evaluateAll(items => items.map(meter => [meter.getAttribute('aria-label'), meter.getAttribute('value')])),
    [
      ['甲', '0'],
      ['乙', '13'],
      ['丙', '4']
    ]
  );
  const download = page.waitForEvent('download');
  await content.locator('a[download="result.csv"]').click();
  const csv = await readFile(await (await download).path(), 'utf8');
  assert.equal(csv.trim(), '"分類","回数","時間(分)"\r\n"甲","1","0"\r\n"乙","1","13"\r\n"丙","1","4"');
});

test('予算0のローカル計算は API キーがあっても課金せず、レポートから実測値と予測ファイルを確認できます', async t => {
  const {provider, chats, decisions, searches} = await fakeProvider();
  const {base, page, runtime} = await dashboard(t, {provider, pace: 0});
  await page.goto(base);
  await page.locator('#plan:enabled').waitFor();
  await page.fill('#mission', '検証標本のデータセットで最高性能を目指してください。欠損率も確認してください。');
  await page.fill('#budget', '0');
  await estimate(page);
  assert.match(await page.innerText('#modeBadge'), /LOCAL/);
  assert.equal(Number(await page.inputValue('#budget')), 0);
  assert.match(await page.innerText('#node-ui'), /モデルの比較/);
  assert.match(await page.innerText('#node-advisor'), /データ品質/);
  await page.click('#start');
  await page.locator('#result .answer-table').waitFor({timeout: 20000});
  assert.ok(await page.isHidden('#runDialog'));
  assert.equal(chats.length + decisions.length + searches.length, 0);
  assert.ok(runtime.list()[0].local);
  assert.match(await page.innerText('#coordination summary'), /ローカル計算 最大同時 2 個体/);
  await page.click('#coordination summary');
  assert.equal(await page.locator('#coordination svg').count(), 1);
  assert.doesNotMatch(await page.innerText('#coordination summary'), /生成 API/);
  await page.click('#reportSummary');
  const content = page.locator('#reportContent');
  await content.locator('.answer-table').waitFor();
  assert.doesNotMatch(await content.innerText(), /モック|下書き|undefined|NaN/);
  assert.match(await content.innerText(), /52 件/);
  assert.equal(await content.locator('.comparison meter').count(), 5);
  const download = page.waitForEvent('download');
  await content.locator('a[download="submission.csv"]').click();
  const csv = await readFile(await (await download).path(), 'utf8');
  assert.match(csv, /^RowKey,Flag\n241,[01]\n/);
  assert.equal(csv.trim().split('\n').length, 53);
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({width, height: 820});
    assert.ok(await page.locator('#reportDialog').evaluate(el => el.scrollWidth <= el.clientWidth + 1), width + 'px');
  }
  await page.click('#askReporter');
  await page.locator('#sendQuestion:enabled').waitFor();
  await page.fill('#questionText', '最終評価の正解率は？');
  await page.click('#sendQuestion');
  await page.locator('.qa-item').first().waitFor();
  assert.match(await page.locator('.qa-item').first().innerText(), /48 件/);
});

test('性能目標と検索回数を事前確認し、生成した処理の試行と未達を履歴とレポートに示します', async t => {
  const {provider, searches, chats} = await fakeProvider(undefined, {
    T1: {technical: '根拠を確認します。', user: '適用範囲を検討します。'},
    T2: {name: '一定値の比較', hypothesis: '基準値を確認します。', command: "jq '[.query[]|0.6]' input.json"},
    T4: {note: '新しいデータで再評価してください。'}
  });
  const complete = provider.complete.bind(provider);
  const gate = Promise.withResolvers<void>();
  provider.complete = async req => {
    if (req.task === 'T2' && req.instance === 'trainer-2') await gate.promise;
    return complete(req);
  };
  const {base, page, runtime} = await dashboard(t, {provider, pace: 0});
  await page.goto(base);
  await page.locator('#plan:enabled').waitFor();
  await page.fill(
    '#mission',
    '検証標本のデータセットで最高性能を目指してください。評価指標はF1です。性能を追求した手法の調査もお願いします。F1>0.9以上を達成してください。'
  );
  await page.fill('#budget', '1');
  await page.click('#settings summary');
  assert.equal(await page.inputValue('#seconds'), '');
  await estimate(page);
  assert.match(await page.innerText('#missionHint'), /F1 > 0\.9.*Researcher ×1.*最大 72 案/);
  assert.match(await page.innerText('#missionHint'), /時間上限は 3600 秒/);
  assert.equal(await page.getAttribute('#seconds', 'placeholder'), '自動(3600秒)');
  assert.match(await page.innerText('#legend'), /Researcher \/ 調査担当 ×1/);
  await page.click('#start');
  await page.locator('#runDialog[open]').waitFor();
  assert.match(await page.innerText('#runTerms'), /最大 72 案.*3600 秒/);
  assert.match(await page.innerText('#runSearch'), /最大 1 回/);
  assert.match(await page.innerText('#runDelivery'), /仮想シェル/);
  assert.equal(searches.length, 0);
  assert.deepEqual(
    chats.map(c => c.task),
    ['ESTIMATE']
  );
  await page.click('#confirmRun');
  const workers = page.locator('#nodes .node[data-role=Worker]');
  try {
    await page.locator('#node-worker2.running .node-instruct').waitFor();
    assert.equal(await workers.count(), 2);
    assert.equal(await page.getAttribute('#node-worker2', 'data-instance'), 'trainer-2');
    assert.match(await page.innerText('#node-worker2 .node-behavior'), /別方式の探索/);
    assert.match(await page.innerText('#node-worker2 .effort-line'), /gpt-\S+\s+effort/);
  } finally {
    gate.resolve();
  }
  await page.locator('#result .answer-table').waitFor({timeout: 20000});
  assert.equal(searches.length, 1);
  assert.match(await page.innerText('#result'), /目標 F1 > 0\.9 は未達/);
  assert.match(await page.innerText('#log'), /TRIAL/);
  await page.click('#reportSummary');
  await page.locator('#reportContent .answer-table').waitFor();
  assert.match(await page.innerText('#reportContent'), /性能目標は未達|目標未達/);
  assert.match(await page.innerText('#reportContent'), /一定値の比較/);
  assert.match(await page.innerText('#reportContent'), /5 回の提案で 1 案を検証しました。.*検証済みの結果を維持/);
  await page.click('#closeReport');
  assert.equal(await workers.count(), 2);
  await page.click('#node-worker2 .node-select');
  await page.click('#details .ask-member');
  // The selector keeps its default until the roster for this report has loaded.
  await page.locator('#questionTarget:enabled').waitFor();
  assert.equal(await page.inputValue('#questionTarget'), 'agent:trainer-2');
  await page.click('#closeReport');
  const {events} = runtime.read(runtime.list()[0].id);
  const baseline = events.find(e => e.type === 'experiment');
  assert.ok(baseline);
  await page.click('#row-' + baseline.seq);
  assert.equal(await workers.count(), 1);
});

test('追加改善の通信障害時は未精算を明記し、履歴から直前の合格版を取得できます', async t => {
  const {provider} = await fakeProvider(undefined, {
    T1: {technical: '根拠を確認します。', user: '適用範囲を検討します。'},
    T4: {note: '次は追加のデータで検証します。'}
  });
  const complete = provider.complete.bind(provider);
  let count = 0;
  provider.complete = async req => {
    if (req.task === 'Q1' && ++count === 2) throw Object.assign(Error(), {status: 503});
    return complete(req);
  };
  const {base, page, runtime} = await dashboard(t, {provider, pace: 0});
  const s = await runtime.wait(
    runtime.start({
      mission: '検証標本 の F1 > 0.9 を目指してください。',
      budget: 1000000,
      dynamicTools: false,
      languageRoles: true
    })
  );
  assert.equal(s.status, 'failed');
  assert.ok(s.reserved > 0);
  await page.goto(base + '/?run=' + s.id);
  await page.locator('#result .retained-output .answer-table').waitFor();
  assert.match(await page.innerText('#result'), /未精算の予約額/);
  assert.match(await page.innerText('#result'), /反復 1/);
  assert.equal(await page.innerText('#policyStatus'), 'FAIL');
  await page.click('#reportSummary');
  const content = page.locator('#reportContent');
  await content.locator('.retained-output .answer-table').waitFor();
  assert.match(await content.innerText(), /未精算/);
  assert.match(await content.innerText(), /直前の合格版/);
  assert.match(await content.innerText(), /HTTP 503/);
  const href = await content.locator('a[download="submission.csv"]').getAttribute('href');
  assert.equal(href, '/apps/' + s.id + '/1/1/submission.csv');
  assert.equal((await (await page.request.get(base + href)).text()).trim().split('\n').length, 53);
  const raw = await (await page.request.get(base + '/api/runs/' + s.id + '/audit')).json();
  assert.equal(raw.state.report.retained, undefined);
  assert.equal(raw.state.reserved, s.reserved);
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({width, height: 820});
    assert.ok(await page.locator('#reportDialog').evaluate(el => el.scrollWidth <= el.clientWidth + 1), width + 'px');
  }
  assert.equal(count, 2);
});

test('計算の所見は費用確認後に並列で依頼し、連携の記録を選択するとその時点の情報だけを表示します', async t => {
  const {provider, chats} = await fakeProvider(undefined, {
    T1: {technical: '独立性を確認します。', user: '誤用に注意します。'},
    T2: {
      name: '検証用の候補',
      hypothesis: '入力の区分ごとに比較します。',
      command: `jq '[.query[] | if .x1=="hi" then 0.9 else 0.1 end]' input.json`
    },
    T4: {note: '次は追加のデータで検証します。'}
  });
  const complete = provider.complete.bind(provider);
  provider.complete = async req => {
    await new Promise(resolve => setTimeout(resolve, 25));
    return complete(req);
  };
  const {base, page, runtime} = await dashboard(t, {provider, pace: 0});
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(base);
  await estimate(page);
  await page.fill('#mission', '検証標本のデータセットで最高性能を目指してください。');
  // Keep both follow-up opinions in one parallel batch even when the
  // cheaper actual Observer call frees enough money for separate passes.
  await page.click('#settings summary');
  await page.fill('#iterations', '2');
  await estimate(page);
  await page.click('#start');
  await page.locator('#runDialog[open]').waitFor({timeout: 5000});
  assert.match(await page.innerText('#runDestination'), /集計値/);
  assert.deepEqual(
    chats.map(c => c.task),
    ['ESTIMATE', 'ESTIMATE']
  );
  const state = await confirmOnlyRun(page, base, runtime);
  assert.equal(state.status, 'completed');
  await page.locator('#result .answer-table').waitFor({timeout: 15000});
  assert.match(await page.innerText('#result'), /追加のデータ/);
  assert.match(await page.innerText('#result'), /分割ごとの安定性/);
  assert.match(await page.innerText('#result'), /開発時の誤判定/);
  await page.click('#node-observer .node-select');
  assert.match(await page.innerText('#details'), /追加査読は最大 1 回/);
  assert.doesNotMatch(await page.innerText('#details'), /90 点を目安/);
  assert.match(await page.innerText('#coordination summary'), /生成 API 最大同時 2 個体/);
  await page.click('#coordination summary');
  const trace = page.locator('#coordination');
  // The generated tool runs before the two parallel review batches.
  assert.equal(await trace.locator('svg').count(), 2);
  const link = trace.getByRole('button', {name: /Q1 reviewer .*T4 lead .*所見/});
  assert.equal(await link.count(), 2);
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({width, height: 900});
    assert.ok(await trace.evaluate(el => el.scrollWidth <= el.clientWidth + 1), width + 'px');
  }
  const instructions = trace.getByRole('button', {name: /T1 lead .*Q1 reviewer .*担当への指示/});
  assert.equal(await instructions.count(), 2);
  await instructions.last().click();
  assert.equal(await link.count(), 1);
  await instructions.first().click();
  assert.equal(await link.count(), 0);
  assert.deepEqual(errors, []);
});
