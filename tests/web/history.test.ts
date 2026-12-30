import assert from 'node:assert/strict';
import test from 'node:test';
import {dashboard, estimate} from '../fixtures/dashboard.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

test('HTTP 400 の履歴から失敗した担当、送信先、項目と未精算を確認でき、再送や本文の表示はありません', async t => {
  let attempts = 0;
  const {provider} = await fakeProvider(undefined, {}, undefined, () => {
    attempts++;
    return Response.json(
      {
        error: {type: 'invalid_request_error', param: 'reasoning.effort', message: 'private-error-body'}
      },
      {status: 400}
    );
  });
  const {page, runtime, base} = await dashboard(t, {provider, pace: 0});
  const s = await runtime.wait(
    runtime.start({
      mission: '一般的なタスク管理ツールを作成してください。',
      budget: 1_000_000,
      languageRoles: true
    })
  );
  assert.equal(s.status, 'failed');
  await page.goto(base + '/?run=' + s.id);
  await page.locator('#notice').filter({hasText: 'HTTP 400'}).waitFor();
  const text = await page.innerText('#notice');
  assert.match(text, /Manager.*T1.*Responses API.*gpt-6\.2-sol.*HTTP 400.*reasoning.*予約額/);
  assert.equal(await page.innerText('#reportMessage'), text);
  await page.click('#node-lead [data-step=lead]');
  assert.match(await page.innerText('.effort-panel'), /System 2 · Responses API/);
  assert.doesNotMatch(await page.innerText('body'), /private-error-body/);
  assert.equal(attempts, 1);
});

test('履歴を読み直しても、反復の自動設定と利用者が指定した3回を区別します', async t => {
  const {page, runtime, base} = await dashboard(t, {pace: 0});
  for (const iterations of [undefined, 3]) {
    const id = runtime.start({iterations, fault: false});
    const s = await runtime.wait(id);
    assert.equal(s.status, 'completed');
    await page.goto(base + '/?run=' + id);
    await page.locator('#result a').first().waitFor();
    // The result can render before the saved settings are ready for input.
    await page.locator('.setup:not([inert])').waitFor();
    assert.equal(await page.inputValue('#history'), id);
    assert.equal(await page.inputValue('#iterations'), iterations ? '3' : '');
    await page.fill('#budget', '1');
    await estimate(page);
    await page.click('#showBudget');
    assert.match(await page.innerText('#breakdown'), iterations ? /最大 3 反復/ : /改善が収束するまで/);
    await page.click('#closeBudget');
  }
  assert.equal(runtime.list().length, 2);
});

test('履歴からの新規命題は自動編成に戻り、確認済みの履歴だけを削除する', async t => {
  const {base, page, runtime} = await dashboard(t);
  const keep = runtime.start({mission: 'タスク管理アプリを作成', fault: false});
  await runtime.wait(keep);
  const id = runtime.start({
    mission: '既存のタスク管理を改善',
    strategy: 'hierarchical',
    mode: 'single',
    budget: 50000,
    fault: false
  });
  await runtime.wait(id);
  await page.goto(base + '/?run=' + id);
  await page.locator('#result a').first().waitFor();
  assert.equal(await page.inputValue('#budget'), '0.05');
  await page.fill('#mission', '複数の部署が対等な担当を持つタスク管理');
  await estimate(page);
  assert.equal(await page.inputValue('#history'), '');
  assert.equal(await page.inputValue('#mode'), 'fleet');
  assert.equal(await page.inputValue('#strategy'), 'auto');
  assert.match(await page.innerText('#strategyName'), /FEDERATED/);
  assert.notEqual(await page.inputValue('#budget'), '0.05');
  assert.ok(await page.isEnabled('#deleteRun'));
  assert.equal(new URL(page.url()).search, '');
  await page.selectOption('#history', id);
  await page.click('#deleteRun');
  await page.locator('#deleteDialog[open]').waitFor();
  assert.match(await page.innerText('#deleteSummary'), /選択 1 件/);
  assert.match(await page.locator('#historyRows .checked').innerText(), /既存のタスク管理/);
  await page.click('#dismissDelete');
  assert.equal(runtime.list().length, 2);
  await page.click('#deleteRun');
  await page.click('#reviewDelete');
  await page.click('#confirmDelete');
  await page.locator('#historyNotice').filter({hasText: '削除しました'}).waitFor();
  assert.deepEqual(
    runtime.list().map(r => r.id),
    [keep]
  );
  assert.equal(await page.locator('#result a').count(), 0);
  assert.equal((await fetch(base + '/apps/' + id + '/1/1/result.html')).status, 404);
  assert.equal(await page.inputValue('#history'), '');
  assert.ok(await page.isHidden('#download'));
  await page.reload();
  await estimate(page);
  assert.equal(await page.locator('#history option').count(), 2);
  assert.ok(await page.isEnabled('#deleteRun'));
  await page.selectOption('#history', keep);
  await page.locator('#result a').first().waitFor();
  assert.ok(await page.isEnabled('#deleteRun'));
});

test('表から範囲選択し、絞り込み後の選択だけを一括削除する', async t => {
  const {base, page, runtime} = await dashboard(t);
  for (let i = 0; i < 52; i++) runtime.start({mission: (i < 3 ? '照合対象' : '保持') + ' ' + i, budget: 0});
  const keep = runtime.start();
  runtime.control(keep, 'pause');
  await runtime.wait(keep);
  await page.goto(base);
  await page.click('#deleteRun');
  await page.locator('#deleteDialog[open]').waitFor();
  assert.equal(await page.locator('#historyRows tr').count(), 53);
  assert.equal(await page.locator('#historyRows input:disabled').count(), 1);
  await page.locator('#historyRows input:enabled').first().click();
  await page
    .locator('#historyRows input:enabled')
    .nth(3)
    .click({modifiers: ['Shift']});
  assert.equal(await page.locator('#historyRows input:checked').count(), 4);
  await page.fill('#historySearch', '照合対象');
  assert.equal(await page.locator('#historyRows input:checked').count(), 0);
  await page.click('#historyAll');
  await page.click('#historyTable th[data-key=mission] button');
  assert.equal(await page.locator('#historyRows input:checked').count(), 3);
  assert.match(await page.locator('#historyRows tr').first().innerText(), /照合対象 0/);
  await page.click('#reviewDelete');
  await page.click('#backToSelection');
  await page.click('#clearRuns');
  assert.ok(await page.isDisabled('#reviewDelete'));
  await page.click('#selectAllRuns');
  await page.click('#reviewDelete');
  await page.click('#confirmDelete');
  await page.locator('#historyNotice').filter({hasText: '3 件'}).waitFor();
  assert.equal(runtime.list(true).length, 50);
  assert.ok(runtime.list(true).every(row => !row.mission.includes('照合対象')));
  assert.equal(await page.inputValue('#history'), keep);
  assert.equal(runtime.state(keep).status, 'paused');
});

test('実モデル用の確認画面に自動の停止条件を表示し、4回目以降の監査と履歴も反復上限と区別します', async t => {
  const {provider} = await fakeProvider();
  let runs = 0;
  const {page, runtime, base} = await dashboard(t, {
    provider,
    pace: 0,
    runner: async () => [{name: '記録を照合します', target: 'T3', ok: ++runs >= 5}],
    inspectUser: async () => Array(5).fill({name: '操作', ok: true})
  });
  await page.goto(base);
  await page.locator('#plan:enabled').waitFor();
  await page.fill('#mission', '来場者の記録アプリを作ってください。');
  await page.selectOption('#strategy', 'single');
  await page.fill('#budget', '1');
  await estimate(page);
  assert.equal(await page.inputValue('#iterations'), '');
  await page.click('#showBudget');
  assert.match(await page.innerText('#breakdown'), /5 回連続で進展がなければ/);
  await page.click('#closeBudget');
  await page.click('#start');
  await page.locator('#runDialog[open]').waitFor();
  const terms = await page.innerText('#runTerms');
  assert.match(terms, /回数は自動.*5 回連続/);
  assert.doesNotMatch(terms, /最大 3 反復|null|undefined/);
  await page.click('#confirmRun');
  await page.locator('#result a').first().waitFor();
  const {id} = runtime.list()[0];
  const s = runtime.state(id);
  assert.equal(s.iteration, 5);
  assert.equal(s.plan.config.iterations, null);
  await page.goto(base + '/?run=' + id);
  await page.locator('#result a').first().waitFor();
  assert.equal(await page.inputValue('#iterations'), '');
  await page.click('#node-observer .node-select');
  const detail = await page.innerText('#details');
  assert.match(detail, /反復 5.*完了判定/);
  assert.match(detail, /進展なし 3 \/ 5 回/);
  assert.doesNotMatch(detail, /反復 5 \/ 3|反復 \d+ \/ null|undefined/);
});
