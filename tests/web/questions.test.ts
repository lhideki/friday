import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import type {Fact, QuestionView} from '../../src/contracts/index.ts';
import {counter} from '../fixtures/artifact-fixture.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {dashboard, estimate} from '../fixtures/dashboard.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

test('フリートに質問すると実行中から完了まで同じ欄で全個体を参照し、送信時の記録から1回で回答します', async t => {
  const answer: {known: boolean; answer: string; sources: number[]} = {
    known: true,
    answer: '画面と保存を分担しています。',
    sources: []
  };
  const {provider, chats} = await fakeProvider(undefined, {QUESTION: answer});
  const release = Promise.withResolvers<void>(),
    complete = provider.complete.bind(provider);
  provider.complete = async req => {
    assert.ok(req.task != null);
    if (['T2', 'T3'].includes(req.task)) await release.promise;
    return complete(req);
  };
  const {base, page, runtime} = await dashboard(t, {provider, pace: 5});
  const id = runtime.start({iterations: 1, budget: 500000});
  t.after(() => release.resolve());
  await page.goto(base);
  await page
    .locator('#eventStream')
    .getByText(/2 件を並列処理/)
    .waitFor();
  await page.click('#askFleet');
  await page.locator('#sendQuestion:enabled').waitFor();
  assert.equal(await page.inputValue('#questionTarget'), 'fleet');
  assert.match(await page.innerText('#questionScope'), /送信時点の最新/);
  assert.equal(await page.locator('#questionTarget option[value="agent:lead"]').count(), 1);
  const active = runtime.state(id);
  assert.equal(active.status, 'running');
  assert.ok(active.report);
  answer.sources = [active.report.seq];
  await page.fill('#questionText', '今、誰が何をしていますか？');
  await page.click('#sendQuestion');
  await page.locator('.qa-item').waitFor();
  const calls = () => chats.filter(c => c.task === 'QUESTION');
  assert.equal(calls().length, 1);
  const context: {target: string; facts: Fact[]} = JSON.parse(expectValue(calls()[0].prompt.split('\n資料 ').at(-1)));
  assert.equal(context.target, 'fleet');
  const facts = context.facts.filter(f => f.instance);
  assert.deepEqual(
    new Set(facts.map(f => f.instance)),
    new Set(active.plan.formation.instances.filter(i => i.addressable).map(i => i.id))
  );
  assert.ok(facts.some(f => f.instance === 'lead' && /T1 設計\(完了\).*T4 統合\(未完了\)/.test(f.text)));
  assert.ok(facts.some(f => f.instance === 'author' && /T2 成果物の作成\(実行中\)/.test(f.text)));
  assert.ok(facts.every(f => f.event <= expectValue(active.report).seq));
  assert.match(await page.innerText('.qa-item'), /フリート全体.*Reporter[\s\S]*画面と保存.*[\s\S]*モデルによる回答/);
  assert.equal(runtime.state(id).status, 'running');
  const question = '検査結果はどうなりましたか？';
  await page.fill('#questionText', question);
  release.resolve();
  const finished = await runtime.wait(id);
  assert.equal(finished.status, 'completed');
  await page
    .locator('#questionScope')
    .getByText(/この実行の記録/)
    .waitFor();
  assert.equal(await page.inputValue('#questionText'), question);
  answer.sources = [finished.seq];
  answer.answer = '検査結果を確認しました。';
  await page.click('#sendQuestion');
  await page.locator('.qa-item').nth(1).waitFor();
  assert.equal(calls().length, 2);
  const data: QuestionView = await (await fetch(base + '/api/runs/' + id + '/questions?at=' + finished.seq)).json();
  assert.deepEqual(
    data.records.map(r => [r.target, r.seq, r.method]),
    [
      ['fleet', active.report.seq, 'model'],
      ['fleet', finished.seq, 'model']
    ]
  );
  assert.equal(data.account.count, 2);
  assert.ok(finished.cost + data.account.spent <= finished.plan.config.budget);
  await page.click('#closeReport');
  await page.click('#node-ui .node-select');
  await page.click('#details .ask-member');
  await page.locator('#sendQuestion:enabled').waitFor();
  assert.equal(await page.inputValue('#questionTarget'), 'agent:author');
  assert.equal(await page.locator('.qa-item').count(), 2);
});

test('質問の @ 候補をキーボードとクリックで選び、曖昧な宛先では送信せず再生時点を守ります', async t => {
  const {base, page, runtime} = await dashboard(t, {pace: 0});
  const s = await runtime.wait(runtime.start({iterations: 1, budget: 200000, fault: false}));
  await page.goto(base + '/?run=' + s.id);
  await page.click('#askFleet');
  await page.locator('#sendQuestion:enabled').waitFor();
  assert.match(await page.innerText('#questionCharge'), /外部モデルの利用料金は発生しません/);
  await page.fill('#questionText', '@Worker');
  const matches = page.locator('#mentionList [role=option]');
  assert.equal(await matches.count(), 2);
  assert.match(await matches.nth(0).innerText(), /@author.*成果物の作成/);
  assert.match(await matches.nth(1).innerText(), /@cases.*受入試験の設計/);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  assert.equal(await page.inputValue('#questionTarget'), 'agent:cases');
  assert.equal(await page.inputValue('#questionText'), '');
  assert.ok(await page.isHidden('#mentionList'));
  await page.fill('#questionText', '@Worker 担当は？');
  await page.click('#sendQuestion');
  assert.match(await page.innerText('#questionStatus'), /複数/);
  assert.equal(await page.locator('.qa-item').count(), 0);
  await page.fill('#questionText', '@');
  await page.keyboard.press('Escape');
  assert.ok(await page.isVisible('#reportDialog'));
  await page.fill('#questionText', '@author');
  await matches.filter({hasText: /^@author/}).click();
  assert.equal(await page.inputValue('#questionTarget'), 'agent:author');
  await page.fill('#questionText', '何を担当しましたか？');
  await page.click('#sendQuestion');
  await page.locator('.qa-item').waitFor();
  assert.match(await page.innerText('.qa-item'), /成果物の作成/);
  await page.fill('#questionText', '@fleet 各担当の進捗は？');
  assert.equal(await page.inputValue('#questionTarget'), 'fleet');
  assert.equal(await page.inputValue('#questionText'), '各担当の進捗は？');
  await page.click('#sendQuestion');
  await page.locator('.qa-item').nth(1).waitFor();
  assert.match(
    await page.locator('.qa-item').first().innerText(),
    /フリート全体[\s\S]*T1 設計\(完了\).*T4 統合\(完了\)/
  );
  for (const width of [390, 320, 1280]) {
    await page.setViewportSize({width, height: 800});
    await page.fill('#questionText', '@');
    assert.ok(await page.locator('#reportDialog').evaluate(el => el.scrollWidth <= el.clientWidth + 1), width + 'px');
    await page.fill('#questionText', '');
  }
  await page.click('#closeReport');
  const at = expectValue(runtime.read(s.id).events.find(e => e.type === 'plan')).seq;
  await page.locator('#position').evaluate((el: HTMLInputElement, seq) => {
    el.value = String(seq);
    el.dispatchEvent(new Event('input'));
  }, at);
  await page.click('#askFleet');
  await page.locator('#sendQuestion:enabled').waitFor();
  assert.match(await page.innerText('#questionScope'), /履歴を再生中/);
  assert.equal(await page.locator('.qa-item').count(), 0);
  await page.fill('#questionText', '今、誰が何をしていますか？');
  await page.click('#sendQuestion');
  await page.locator('.qa-item').waitFor();
  assert.match(await page.innerText('.qa-item'), /T1 設計\(未完了\)/);
  assert.doesNotMatch(await page.innerText('.qa-item'), /T[1-4].*\(完了\)/);
});

for (const approve of [false, true])
  test('Manager の追加調査を画面で' + (approve ? '承認して再設計します' : '見送り元の編成で続けます'), async t => {
    const fleet = {role: 'Researcher', reason: '保存の制約について公開仕様の裏付けが必要です。', topic: '制約と反証'};
    const answer: {known: boolean; answer: string; sources: number[]} = {
      known: true,
      answer: fleet.reason,
      sources: []
    };
    const {provider, searches} = await fakeProvider(undefined, {T1: {...counter.T1, fleet}, QUESTION: answer});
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
    assert.match(await page.innerText('#managerProposal'), /制約と反証.*保存の制約/);
    assert.match(await page.innerText('#searchQuote'), /追加で 1 回.*再設計を含む予約上限/);
    assert.ok(await page.isDisabled('#resume'));
    assert.equal(searches.length, 0);
    if (approve) {
      const [{id}] = runtime.list();
      const assessment = runtime.read(id).events.find(e => e.type === 'fleet_assessment');
      assert.ok(assessment);
      answer.sources = [assessment.seq];
      await page.click('#dismissIntervention');
      await page.click('#askFleet');
      await page.locator('#sendQuestion:enabled').waitFor();
      await page.fill('#questionText', '@Manager なぜ Researcher の参加を提案しましたか？');
      await page.click('#sendQuestion');
      await page.locator('.qa-item').waitFor();
      assert.match(await page.innerText('.qa-item'), /Manager.*[\s\S]*保存の制約.*[\s\S]*モデルによる回答/);
      const paused = runtime.state(id);
      assert.equal(paused.status, 'paused');
      assert.equal(searches.length, 0);
      assert.ok(paused.questionUsage);
      assert.ok(paused.questionUsage.spent > 0);
      await page.click('#closeReport');
      await page.click('#intervene');
      const remaining = paused.plan.config.budget - paused.cost - paused.reserved - paused.questionUsage.spent;
      assert.ok((await page.innerText('#searchQuote')).includes('残予算 $' + (remaining / 1e6).toFixed(6)));
      assert.ok(await page.isDisabled('#resume'));
      await page.check('#allowExtra');
      await page.click('#resume');
    } else await page.click('#declineResearch');
    await page.locator('#interventionDialog').waitFor({state: 'hidden'});
    const [{id}] = runtime.list();
    const s = await runtime.wait(id);
    assert.equal(s.status, 'completed');
    assert.equal(s.rev, approve ? 2 : 1);
    assert.equal(searches.length, Number(approve));
    assert.equal(s.reserved, 0);
    assert.ok(s.cost <= s.plan.config.budget);
  });

test('推定と回答は確認なしで LLM を呼び、実行時だけ費用を確認します', async t => {
  const answer: {known: boolean; answer: string; sources: number[]} = {
    known: true,
    answer: '画面の検査を確認しました。',
    sources: []
  };
  const {provider, chats, decisions} = await fakeProvider(undefined, {
    ESTIMATE: {
      strategy: 'matrix',
      difficulty: 'standard',
      workMinutes: 25,
      timeReason: '統合と検証の時間を含めます。',
      repairPercent: 150,
      reason: '画面と保存を分担します。',
      budgetReason: '統合時の調整を見込みます。'
    },
    QUESTION: answer
  });
  const {page, runtime, base} = await dashboard(t, {provider, pace: 0, inspectUser: async () => []});
  await page.goto(base);
  await page.fill('#mission', '一般的なタスク管理ツールを作成してください。追加の査読は不要です。');
  assert.equal(chats.length + decisions.length, 0);
  assert.match(await page.innerText('#estimateCharge'), /実行前でも課金される場合/);
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({width, height: 900});
    assert.ok(await page.locator('#plan').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  await page.click('#plan');
  await page.locator('#start:enabled').waitFor();
  assert.deepEqual(
    chats.map(c => c.task),
    ['ESTIMATE']
  );
  assert.ok(Number((await page.innerText('#cost')).slice(1)) > 0);
  assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.match(await page.innerText('#strategyName'), /MATRIX/);
  assert.match(await page.innerText('#missionHint'), /Manager のモデル推定/);
  await page.click('#comparison summary');
  assert.match(await page.innerText('#comparisonReason'), /統合時の調整/);
  await page.click('#showBudget');
  assert.match(await page.innerText('#breakdown'), /150%[\s\S]*Observer[\s\S]*Reporter/);
  await page.click('#closeBudget');
  await page.fill('#budget', '0.100000');
  assert.match(await page.innerText('#estimateCharge'), /推定結果を利用・追加課金なし/);
  await page.click('#plan');
  await page.locator('#start:enabled').waitFor();
  assert.equal(chats.length, 1);
  assert.match(await page.innerText('#strategyName'), /MATRIX/);
  await page.click('#start');
  await page.locator('#runDialog[open]').waitFor();
  assert.match(await page.innerText('#runTerms'), /推定済み/);
  assert.match(await page.innerText('#runOfficers'), /Router.*Verifier.*Observer.*Reporter/);
  assert.match(await page.innerText('#runDestination'), /隔離シェル/);
  assert.equal(await page.innerText('#runBudget'), '$0.100000');
  await page.click('#confirmRun');
  await page.locator('#streamState').filter({hasText: '完了'}).waitFor();
  const {id} = runtime.list()[0];
  const state = await runtime.wait(id);
  assert.equal(state.status, 'completed');
  assert.equal(state.plan.resolved, 'matrix');
  assert.equal(state.plan.config.budget, 100000);
  assert.ok(state.spending.planning > 0);
  assert.deepEqual(
    chats.slice(-3).map(c => c.task),
    ['VERIFIER', 'OBSERVER', 'REPORTER']
  );
  assert.match(await page.innerText('#node-router .decision-line'), /System 1[\s\S]*判定済み/);
  assert.equal(await page.locator('#node-router .effort-line:visible').count(), 0);
  for (const [index, role] of ['reviewer', 'observer', 'reporter'].entries()) {
    assert.match(await page.innerText('#node-' + role + ' .decision-line'), /System 1/);
    assert.equal(
      await page.innerText('#node-' + role + ' .effort-line .generation-model'),
      chats.slice(-3)[index].model
    );
    assert.match(
      await page.innerText('#node-' + role + ' .effort-line'),
      role === 'reviewer' ? /System 2[\s\S]*low/ : /System 2[\s\S]*high/
    );
  }
  await page.click('#reportSummary');
  assert.match(await page.innerText('#reportContent'), /検査の結果と残る確認事項/);
  await page.click('#askReporter');
  await page.locator('#sendQuestion:enabled').waitFor();
  assert.equal(await page.locator('#questionTarget option[value="Router"]').count(), 1);
  assert.equal(await page.locator('#questionTarget option[value="Verifier"]').count(), 1);
  assert.match(await page.innerText('#questionCharge'), /実モデルで回答する場合.*残予算/);
  assert.equal(await page.getAttribute('#sendQuestion', 'aria-describedby'), 'questionCharge');
  assert.equal(chats.filter(c => c.task === 'QUESTION').length, 0);
  await page.fill('#questionText', '検査結果は？');
  assert.ok(state.report);
  answer.sources = [state.report.seq];
  await page.click('#sendQuestion');
  await page.locator('.qa-item').first().waitFor();
  assert.match(await page.innerText('#questionLog'), /画面の検査を確認しました。[\s\S]*モデルによる回答/);
  assert.match(await page.innerText('#questionAccount'), /質問費/);
  assert.equal(expectValue(chats.at(-1)).task, 'QUESTION');
  assert.equal(await page.locator('dialog[open]').count(), 1);
  assert.ok(await page.isVisible('#reportDialog'));
  assert.equal(chats.filter(c => c.task === 'QUESTION').length, 1);
  const audit = await (await fetch(base + '/api/runs/' + id + '/audit')).json();
  assert.equal(audit.questionUsage.count, 1);
  assert.ok(audit.state.cost + audit.questionUsage.spent <= state.plan.config.budget);
  assert.doesNotMatch(JSON.stringify(audit), /検査結果は？/);
});

test('回答と CSV を画面で確認し、Reporter・Manager・Observer と担当個体の質問履歴を時点ごとに表示します', async t => {
  const {page, base, runtime} = await dashboard(t, {pace: 0});
  const attachments = [{name: 'data.csv', data: Buffer.from('店舗,売上\n東,100\n西,400\n東,200').toString('base64')}];
  const s = await runtime.wait(runtime.start({mission: '店舗別に売上を集計してください。', attachments}));
  assert.equal(s.status, 'completed');
  await page.goto(base + '/?run=' + s.id);
  await page.locator('#result .answer-table tbody').waitFor();
  assert.match(await page.innerText('#result .written-answer'), /店舗=東/);
  assert.equal(await page.locator('#result a[href$="result.html"]').count(), 0);
  assert.equal(await page.locator('#result a[download]').count(), 2);
  const download = page.waitForEvent('download');
  await page.click('#result a[download="summary.csv"]');
  assert.match(await readFile(await (await download).path(), 'utf8'), /店舗=東.*300/);
  await page.click('#reportSummary');
  await page.locator('#reportContent .answer-table').waitFor();
  const chart = page.locator('#reportContent .comparison');
  assert.equal(await chart.locator('meter').count(), 2);
  assert.equal(await chart.locator('meter[aria-label="東"]').getAttribute('value'), '300');
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({width, height: 800});
    assert.ok(await page.locator('#reportDialog').evaluate(el => el.scrollWidth <= el.clientWidth + 1), width + 'px');
  }
  await page.click('#askReporter');
  await page.locator('#sendQuestion:enabled').waitFor();
  const ask = async (question: string) => {
    const n = await page.locator('.qa-item').count();
    await page.fill('#questionText', question);
    await page.click('#sendQuestion');
    await page.waitForFunction(n => document.querySelectorAll('.qa-item').length > n, n);
    return page.locator('.qa-item').first().innerText();
  };
  assert.match(await ask('東の売上合計はいくらですか？'), /Reporter.*回答[\s\S]*合計 300/);
  assert.match(await ask('どのモデルを使いましたか？'), /Reporter \/ 報告担当 → Manager \/ 統括責任者[\s\S]*analyst/);
  assert.match(
    await ask('具体的な検査項目を教えてください。'),
    /Reporter \/ 報告担当 → Observer \/ 監視担当[\s\S]*元データ/
  );
  assert.match(await ask('明日の天気は？'), /Manager \/ 統括責任者 → Observer \/ 監視担当[\s\S]*回答できません/);
  for (const role of ['Reporter', 'Manager', 'Observer']) {
    await page.selectOption('#questionTarget', role);
    assert.match(await page.innerText('#journal summary'), new RegExp(role + ' / .+の作業履歴'));
    assert.ok(await page.locator('#journalList .journal-row').count());
  }
  await page.selectOption('#questionTarget', 'agent:analyst');
  await page.click('#journal summary');
  assert.match(await page.innerText('#journalList'), /summary.csv/);
  await page.click('#journal summary');
  assert.match(await ask('何を担当しましたか？'), /analyst[\s\S]*数値集計/);
  for (const width of [390, 320, 1280]) {
    await page.setViewportSize({width, height: 800});
    assert.ok(await page.locator('#reportDialog').evaluate(el => el.scrollWidth <= el.clientWidth + 1), width + 'px');
  }
  const journalURL = base + '/api/runs/' + s.id + '/questions';
  assert.equal((await fetch(journalURL)).status, 400);
  assert.equal(
    (await fetch(journalURL, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}'})).status,
    404
  );
  await page.reload();
  await page.locator('#reportSummary').waitFor();
  await page.click('#reportSummary');
  await page.click('#askReporter');
  await page.locator('.qa-item').nth(4).waitFor();
  const event = page.locator('.qa-item').first().locator('button').first();
  const seq = Number(expectValue((await event.innerText()).match(/\d+/))[0]);
  await event.click();
  assert.ok(await page.isHidden('#reportDialog'));
  assert.equal(await page.inputValue('#position'), String(seq));
  await page.click('#reportSummary');
  await page.click('#askReporter');
  await page.locator('#sendQuestion:enabled').waitFor();
  assert.equal(await page.locator('.qa-item').count(), 0);
  await page.click('#closeReport');
  await page.click('#node-data .node-select');
  await page.click('#details .ask-member');
  await page.locator('#sendQuestion:enabled').waitFor();
  assert.equal(await page.inputValue('#questionTarget'), 'agent:analyst');
  await page.click('#askReporter');
  assert.ok(await page.isVisible('#reportContent'));
  assert.equal(await page.locator('#reportContent .answer-table').count(), 0);
  assert.equal(runtime.read(s.id).state.seq, s.seq);
});
