import assert from 'node:assert/strict';
import test from 'node:test';
import {dashboard, estimate} from '../fixtures/dashboard.ts';
import {documentReplies, mission, passages} from '../fixtures/document-quality.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

test('管制画面の最終査読は明示選択と担当・転送範囲の承認後だけ実行し、履歴と新規の設定を区別します', async t => {
  const clear = {result: 'clear', criterion: 0, section: 0};
  const {provider, chats} = await fakeProvider(undefined, {
    ...documentReplies([passages.valid, passages.valid, passages.valid, passages.paraphrase]),
    READANSWER: clear,
    READREPORT: clear
  });
  const reviewing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const complete = provider.complete.bind(provider);
  provider.complete = async request => {
    if (request.task === 'READREPORT') {
      reviewing.resolve();
      await release.promise;
    }
    return complete(request);
  };
  const {runtime, base, page} = await dashboard(t, {provider, pace: 0});
  t.after(() => release.resolve());
  await page.setViewportSize({width: 1440, height: 1000});
  await page.goto(base);
  await page.locator('#plan:enabled').waitFor();
  await page.selectOption('#strategy', 'single');
  await page.fill('#budget', '5');
  await page.fill('#mission', mission);
  await page.click('#settings summary');
  await page.selectOption('#engine', 'id:gpt-6.2-sol');
  assert.equal(await page.inputValue('#finalReview'), '');
  await page.selectOption('#finalReview', 'independent');
  await page.fill('#iterations', '1');
  await page.fill('#seconds', '600');
  await page.click('#settings summary');
  await estimate(page);
  const preview = page.waitForResponse(res => res.url().endsWith('/api/plan') && res.request().method() === 'POST');
  await page.click('#start');
  await page.locator('#runDialog[open]').waitFor();
  const text = await page.innerText('#runOfficers');
  assert.match(text, /回答査読.*報告書査読/);
  assert.match(text, /独立査読.*命題原文.*受入条件.*回答全文.*報告書/);
  assert.ok(chats.every(c => c.task === 'ESTIMATE'));
  assert.equal(runtime.list().length, 0);
  const checked = await preview;
  const request = {
    ...checked.request().postDataJSON(),
    confirm: true,
    reviewConsent: (await checked.json()).reviewConsent
  };
  const send = (data: object) => page.request.post(base + '/api/runs', {headers: {'x-friday': '1'}, data});
  assert.equal((await send({...request, confirm: false})).status(), 400);
  assert.equal((await send({...request, finalReview: 'self'})).status(), 409);
  assert.equal((await send({...request, reviewConsent: undefined})).status(), 409);
  const changed = await send({...request, budget: request.budget - 1});
  assert.equal(changed.status(), 409);
  assert.match(await changed.text(), /最終査読/);
  assert.equal(runtime.list().length, 0);
  const launch = page.waitForResponse(res => res.url() === base + '/api/runs' && res.request().method() === 'POST');
  await page.click('#confirmRun');
  const res = await launch;
  assert.equal(res.status(), 201, await res.text());
  const {id} = await res.json();
  try {
    await reviewing.promise;
    assert.ok(runtime.state(id).finalReview?.candidate?.document);
    for (const path of ['', '/audit', '/report']) {
      const record = await page.request.get(base + '/api/runs/' + id + path);
      assert.equal(record.status(), 200);
      assert.ok(!(await record.text()).includes(passages.paraphrase));
    }
  } finally {
    release.resolve();
  }
  const s = await runtime.wait(id);
  assert.equal(s.status, 'completed', s.report?.summary);
  assert.equal(s.plan.config.allowJoins, false);
  assert.equal(chats.filter(c => c.task.startsWith('READ')).length, 2);
  assert.equal(runtime.list().length, 1);
  await page.goto(base + '/?run=' + id);
  await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('#finalReview')?.value === 'independent');
  await page.click('#reportSummary');
  const report = page.locator('#reportDialog');
  await report.locator('.report-authored').waitFor();
  assert.ok((await report.innerText()).includes(passages.paraphrase));
  assert.match(await report.innerText(), /独立査読/);
  const appendix = report.locator('.report-activity');
  assert.equal(await appendix.locator('.activity-row').filter({hasText: 'Generalist'}).count(), 1);
  assert.match(await appendix.innerText(), /執筆した.*報告書「規程の要点」/);
  assert.doesNotMatch(await appendix.innerText(), /開封|返金|キット/);
  const markdown = await page.request.get(base + (await page.getAttribute('#saveReport', 'href')));
  assert.equal(markdown.status(), 200);
  for (const text of await appendix.locator('.activity-row>span').allTextContents())
    assert.ok((await markdown.text()).includes(text));
  const source = appendix.locator('button').first();
  const seq = await source.getAttribute('data-seq');
  await source.click();
  assert.ok(await report.isHidden());
  assert.equal(await page.inputValue('#position'), seq);
  await page.fill('#mission', '別の依頼を要約してください。');
  assert.equal(await page.inputValue('#finalReview'), '');
  assert.equal(chats.filter(c => c.task.startsWith('READ')).length, 2);
});
