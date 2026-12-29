import assert from 'node:assert/strict';
import test from 'node:test';
import {openAIModels} from '../../src/models/catalog.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {dashboard, estimate, runner} from '../fixtures/dashboard.ts';
import {fakeProvider, searchResponse} from '../fixtures/research-fixture.ts';

test('参加人数を変えずにモデルだけを見直した場合は、予算台帳と報告書に両方の候補を表示します', async t => {
  const sections = [{heading: '方針', body: '全体の作業を確認します。'}];
  const {provider, chats} = await fakeProvider(undefined, {
    T1: {title: '連絡', summary: '計画を確認します。', points: ['実施日']},
    T2: {sections, support: 'UserReviewer'},
    T3: {points: ['実施日を確認します。'], support: 'Reviewer'},
    T4: {title: '現在の予定', summary: '連絡します。', sections}
  });
  provider.catalog.models = [...openAIModels];
  const {base, page, runtime} = await dashboard(t, {provider, pace: 0});
  const s = await runtime.wait(
    runtime.start({
      mission: '集会の案内文を書いてください。',
      strategy: 'hierarchical',
      budget: 1600000,
      iterations: 2,
      languageRoles: true,
      allowJoins: true
    })
  );
  assert.equal(s.status, 'completed');
  const {events} = runtime.read(s.id);
  const change = expectValue(events.find(e => e.intervention?.roleRequested === 'UserReviewer')).intervention!;
  assert.equal(change.action, 'reassign');
  assert.equal(change.task, 'U1');
  assert.equal(change.previous, 'gpt-6.3-astra');
  assert.equal(change.model, 'gpt-6.2-sol');
  assert.ok(change.before.shortfall && change.after?.shortfall === 0);
  assert.deepEqual(
    chats.filter(c => c.task === 'U1').map(c => c.model),
    [change.model]
  );
  assert.equal(s.reserved, 0);
  assert.ok(s.cost <= s.plan.config.budget);
  await page.goto(base + '/?run=' + s.id);
  await page.click('#fundingSummary');
  const check = (text: string) => {
    assert.match(text, /UserReviewer.*gpt-6\.3-astra.*gpt-6\.2-sol/);
    assert.doesNotMatch(text, /1 個体から 1 個体/);
  };
  check(await page.innerText('#details .budget-ledger'));
  await page.click('#reportSummary');
  check(await page.innerText('#reportContent'));
});

test('個体番号を凡例・通信図・詳細・介入で照合し、選択した Researcher だけ再検索する', async t => {
  // Keep the first batch in flight until the dashboard has requested a pause.
  const release = Promise.withResolvers<void>();
  const {provider, searches} = await fakeProvider(async () => {
    await release.promise;
    return searchResponse();
  });
  const {base, page, runtime} = await dashboard(t, {provider, pace: 0});
  t.after(() => release.resolve());
  await page.goto(base);
  await estimate(page);
  assert.match(await page.innerText('#instances'), /3 個体/);
  assert.match(await page.innerText('#legend'), /Worker \/ 専門実行担当 ×2/);
  assert.match(await page.innerText('#node-ui .member-badge'), /Worker 1\/2/);
  assert.match(await page.innerText('#node-data .member-badge'), /Worker 2\/2/);
  assert.equal(await page.innerText('#node-ui .node-behavior'), '担当　成果物の作成');
  assert.equal(await page.innerText('#node-data .node-behavior'), '担当　受入試験の設計');
  assert.equal(await page.locator('.node[data-instance="lead"]').count(), 1);
  assert.equal(await page.locator('.node[data-role=Manager]').count(), 1);
  assert.equal(await page.locator('#node-merge').count(), 0);
  assert.deepEqual(await page.locator('#node-lead .step-choice').allTextContents(), ['T1 設計', 'T4 統合']);
  assert.match(await page.innerText('#node-lead .instance-line'), /兼務/);
  await page.click('#node-lead [data-step=merge]');
  assert.equal(await page.getAttribute('#node-lead [data-step=merge]', 'aria-pressed'), 'true');
  assert.match(await page.innerText('#details'), /SELECTED AGENT \/ T4[\s\S]*個体 ID　lead/);
  await page.fill('#mission', '既存のタスク管理ツールを修正');
  await estimate(page);
  assert.match(await page.innerText('#legend'), /Worker \/ 専門実行担当 ×2/);
  assert.match(await page.innerText('#instances'), /3 個体/);
  assert.equal(await page.locator('#node-data').count(), 1);
  await page.click('#node-data .node-select');
  assert.match(await page.innerText('#details'), /SELECTED AGENT \/ T3[\s\S]*個体 ID　cases/);
  await page.fill('#mission', 'Web検索して公式資料を調査');
  await estimate(page);
  assert.match(await page.innerText('#legend'), /Researcher \/ 調査担当 ×1/);
  assert.match(await page.innerText('#instances'), /1 個体/);
  await page.fill('#mission', 'Researcher 3名で Web 検索して最新の仕様を調査');
  await estimate(page);
  assert.match(await page.innerText('#legend'), /Researcher \/ 調査担当 ×3/);
  assert.match(await page.innerText('#instances'), /3 個体/);
  assert.equal(await page.locator('.node[data-role=Researcher]').count(), 3);
  assert.deepEqual(
    await page.locator('.node[data-role=Researcher] .node-title').allTextContents(),
    Array(3).fill('Researcher / 調査担当')
  );
  const viewpoints = await page.locator('.node[data-role=Researcher] .node-behavior').allTextContents();
  assert.deepEqual(new Set(viewpoints), new Set(['担当　公式資料と基本仕様', '担当　事例と比較', '担当　制約と反証']));
  const second = await page.innerText('#node-research2 .node-behavior');
  await page.click('#start');
  await page.locator('#runDialog[open]').waitFor();
  assert.match(await page.innerText('#runSearch'), /最大 3 回/);
  assert.match(await page.innerText('#runSearch'), /0\.030000/);
  assert.equal(searches.length, 0);
  await page.click('#cancelRun');
  await page.click('#start');
  await page.click('#confirmRun');
  await page.locator('#pause').waitFor();
  assert.equal(await page.locator('.node-instruct:visible').count(), 3);
  const [pause] = await Promise.all([
    page.waitForResponse('**/api/runs/*/control'),
    page.click('#node-research2 .node-instruct')
  ]);
  assert.equal(pause.request().postDataJSON().action, 'pause');
  assert.ok(pause.ok());
  release.resolve();
  await page.locator('#resume:enabled').waitFor();
  assert.equal(await page.inputValue('#target'), 'researcher-2');
  assert.match(await page.innerText('#target option[value="role:Researcher"]'), /3 個体/);
  assert.equal(await page.locator('#target option[value^="researcher-"]').count(), 3);
  assert.ok((await page.innerText('#target option[value="researcher-2"]')).includes(second.slice(3)));
  await page.click('#dismissIntervention');
  await page.click('#node-research2 .node-select');
  await page.getByRole('button', {name: 'Researcher / 調査担当 全体に指示(3)'}).click();
  assert.equal(await page.inputValue('#target'), 'role:Researcher');
  await page.click('#dismissIntervention');
  await page.getByRole('button', {name: 'この個体に指示'}).click();
  assert.equal(await page.inputValue('#target'), 'researcher-2');
  await page.fill('#message', '導入例を確認');
  await page.click('#steer');
  await page.locator('#searchReview').waitFor();
  assert.match(await page.innerText('#searchQuote'), /researcher-2.*1 回/);
  assert.ok(await page.isDisabled('#resume'));
  await page.click('#undo');
  await page.locator('#searchReview').waitFor({state: 'hidden'});
  await page.fill('#message', '事例の件数を確認');
  await page.click('#steer');
  await page.check('#allowExtra');
  await page.click('#resume');
  await page.locator('#result .research-report p a').first().waitFor();
  assert.equal(await page.locator('#result .research-report').count(), 3);
  assert.equal(
    await page.locator('#result .research-report p a').first().getAttribute('href'),
    'https://example.com/source'
  );
  assert.equal(searches.length, 4);
  assert.match(expectValue(searches.at(-1)).input, /事例の件数を確認/);
  const [row] = runtime.list();
  assert.equal(row.status, 'completed');
  assert.equal(await page.locator('.node-instruct:visible').count(), 0);
  assert.equal(await page.locator('#result a[href$="result.html"]').count(), 0);
  await page.click('#node-research2');
  assert.match(await page.innerText('#details'), /個体 researcher-2 · 2\/3/);
  await page.getByRole('button', {name: 'この個体に質問'}).click();
  await page.locator('#questionTarget option[value="agent:researcher-2"]').waitFor({state: 'attached'});
  assert.equal(await page.inputValue('#questionTarget'), 'agent:researcher-2');
  assert.ok((await page.innerText('#questionTarget option:checked')).includes(second.slice(3)));
  await page.keyboard.press('Escape');
  await page.click('#reset');
  assert.equal(await page.locator('#result .research-report').count(), 0);
  assert.match(await page.innerText('#legend'), /Researcher \/ 調査担当 ×3/);
  await page.click('#follow');
  await page.setViewportSize({width: 390, height: 844});
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  for (const i of [1, 2, 3]) {
    const card = page.locator('#node-research' + i);
    assert.ok(await card.isVisible());
    assert.equal(await card.locator('.member-badge').innerText(), 'Researcher ' + i + '/3');
  }
});

test('予算介入と途中参加を画面で確認し、選択した利用者役にだけ指示して再開します', async t => {
  let pause = true,
    id: string;
  const inspectUser = async () => Array.from({length: 5}, (_, i) => ({name: '操作 ' + i, ok: true}));
  const {base, page, runtime} = await dashboard(t, {
    pace: 0,
    inspectUser,
    runner: async () => {
      if (pause) {
        pause = false;
        runtime.control(id, 'pause');
      }
      return runner();
    }
  });
  const mission = 'スマホでの使いやすさと誤操作の取り消しを利用者の観点で評価し、タスク管理アプリを作成';
  id = runtime.start({mission, budget: 50000, fault: false});
  assert.equal((await runtime.wait(id)).status, 'paused');
  await page.goto(base + '/?run=' + id);
  await page.locator('#reportSummary').waitFor();
  await page.click('#reportSummary');
  assert.match(await page.innerText('#reportTitle'), /一時停止/);
  assert.equal(await page.locator('#reportContent a[href$="result.html"]').count(), 0);
  await page.click('#closeReport');
  await page.click('#node-usability2 .node-instruct');
  assert.equal(await page.inputValue('#target'), 'user-reviewer-2');
  assert.match(await page.innerText('#target option[value="role:UserReviewer"]'), /3 個体/);
  assert.equal(await page.locator('#target option[value="role:Reporter"]').count(), 0);
  await page.fill('#message', '取り消し直後の状態を確認してください。');
  await page.click('#steer');
  await page.locator('#undo:enabled').waitFor();
  await page.click('#resume');
  await page.locator('#result a').first().waitFor();
  const {state, events} = runtime.read(id);
  assert.equal(state.status, 'completed');
  assert.equal(state.rev, 2);
  assert.equal(expectValue(events.find(e => e.type === 'steer')).target, 'user-reviewer-2');
  assert.deepEqual(
    events.filter(e => e.rev === 2 && e.type === 'start' && expectValue(e.task).startsWith('U')).map(e => e.task),
    ['U2']
  );
  assert.deepEqual(
    events.filter(e => e.reusedFrom && expectValue(e.task).startsWith('U')).map(e => e.task),
    ['U1', 'U3']
  );
  const small = await runtime.wait(runtime.start({mission, budget: 12000, fault: false}));
  await page.goto(base + '/?run=' + small.id);
  await page.locator('#fundingSummary').waitFor();
  assert.match(await page.innerText('#fundingMessage'), /介入 2 件/);
  assert.match(await page.innerText('#legend'), /UserReviewer \/ 利用者視点の評価担当 ×2/);
  await page.click('#fundingSummary');
  assert.match(await page.innerText('#details .budget-ledger'), /3 個体から 2 個体に集約/);
  await page.click('#reportSummary');
  assert.equal(await page.locator('#reportContent .report-action').count(), 2);
  assert.match(await page.innerText('#reportContent'), /追加を見送り/);
  assert.ok(small.report);
  const seq = small.report.observer.interventions[0].source;
  await page.locator('#reportContent .report-action button').first().click();
  assert.ok(await page.isHidden('#reportDialog'));
  await page.click('#reportSummary');
  assert.equal(await page.getAttribute('#saveReport', 'href'), '/api/runs/' + small.id + '/report?at=' + seq);
  assert.doesNotMatch(await page.innerText('#reportTitle'), /完了/);
  assert.equal((await fetch(base + '/api/runs/' + small.id + '/report?at=0')).status, 400);
  assert.equal((await fetch(base + '/api/runs/' + small.id + '/report?at=1.5')).status, 400);
  const res = await fetch(base + '/api/runs/' + small.id + '/report');
  assert.match(await res.text(), /完了報告/);
});

test('Strategy の単一構成では総合担当1個体を表示し、作業別のモデル選択を維持します', async t => {
  const {page, base, runtime} = await dashboard(t);
  await page.goto(base);
  await estimate(page);
  assert.match(await page.innerText('#strategy option[value=single]'), /単一構成/);
  await page.selectOption('#strategy', 'single');
  await estimate(page);
  assert.equal(await page.inputValue('#mode'), 'fleet');
  assert.ok(await page.isEnabled('#start'));
  assert.match(await page.innerText('#legend'), /Generalist \/ 総合担当 ×1/);
  assert.match(await page.innerText('#instances'), /1 個体/);
  assert.equal(await page.locator('[data-instance="solo"].node').count(), 1);
  assert.equal(await page.locator('#node-ui,#node-data,#node-merge').count(), 0);
  assert.equal(await page.locator('.decision-line:visible').count(), 1);
  assert.equal(await page.locator('#node-lead .step-choice').count(), 4);
  for (const [id, task] of [
    ['ui', 'T2'],
    ['data', 'T3'],
    ['merge', 'T4'],
    ['lead', 'T1']
  ]) {
    await page.click('#node-lead .step-choice[data-step=' + id + ']');
    assert.equal(await page.getAttribute('#node-lead', 'data-step'), id);
    assert.ok((await page.innerText('#details')).includes('SELECTED AGENT / ' + task));
  }
  await page.selectOption('#strategy', 'auto');
  await page.fill('#mission', '最小限のタスク管理ツールを作成してください。');
  await estimate(page);
  assert.match(await page.innerText('#strategyName'), /AUTO → SINGLE/);
  await page.click('#start');
  await page.locator('#result a').first().waitFor();
  const data = runtime.read(runtime.list()[0].id);
  assert.equal(data.state.plan.resolved, 'single');
  assert.ok(data.state.report);
  assert.equal(data.state.report.manager.participants, 1);
  assert.ok(data.events.filter(e => e.type === 'model_call').every(e => e.instance === 'solo'));
  await page.click('#reportSummary');
  assert.match(await page.innerText('#reportContent'), /Decisions API/);
  await page.keyboard.press('Escape');
  await page.fill('#mission', '一般的なタスク管理ツールを作成してください。');
  await estimate(page);
  assert.match(await page.innerText('#strategyName'), /AUTO → HIERARCHICAL/);
});
