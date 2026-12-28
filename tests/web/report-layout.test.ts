import assert from 'node:assert/strict';
import test from 'node:test';
import {dashboard} from '../fixtures/dashboard.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';
import {exportSnapshot} from '../../src/reporting/report-files.ts';
import {reportDocument} from '../../src/reporting/report-export.ts';

test('命題ごとの確定結果を先に表示し、報告画面と出力で根拠を維持します', async t => {
  const {provider} = await fakeProvider();
  const {page, base, runtime} = await dashboard(t, {provider, runner: undefined, pace: 0});
  const cases = [
    {
      kind: 'visual',
      mission: '来場者数のカウンターアプリを作成してください。',
      attachments: undefined,
      budget: 1000000,
      selectors: ['.report-overview .report-gallery', '.report-results'],
      sections: ['screen', 'checks']
    },
    {
      kind: 'data',
      mission: '店舗別に売上を集計してください。',
      attachments: [{name: 'data.csv', data: Buffer.from('店舗,売上\n東,100\n西,400\n東,200').toString('base64')}],
      budget: 1000000,
      selectors: ['.written-answer .comparison', '.written-answer .answer-table', '.report-results'],
      sections: ['answer-body', 'data', 'checks']
    },
    {
      kind: 'research',
      mission: 'Web 検索で公開情報を調べてください。',
      attachments: undefined,
      budget: 1000000,
      selectors: ['.report-research', '.report-results'],
      sections: ['research', 'checks']
    }
  ];
  for (const entry of cases) {
    const state = await runtime.wait(
      runtime.start({
        mission: entry.mission,
        attachments: entry.attachments,
        budget: entry.budget,
        live: entry.kind === 'visual',
        iterations: 2
      })
    );
    assert.equal(state.status, 'completed', state.plan.issues.join());
    await page.goto(base + '/?run=' + state.id);
    await page.click('#reportSummary');
    const content = page.locator('#reportContent');
    if (entry.kind === 'visual') await content.locator('.report-gallery img').first().waitFor();
    if (entry.kind === 'data') await content.locator('.answer-table').waitFor();
    await page.setViewportSize({width: 1440, height: 900});
    if (process.env.FR_REPORT_SHOTS)
      await page.locator('#reportDialog').screenshot({path: process.env.FR_REPORT_SHOTS + '-' + entry.kind + '.png'});
    if (process.env.FR_REPORT_BASELINE) continue;
    assert.equal(await content.getAttribute('data-layout'), entry.kind);
    const ordered = await content.evaluate((root, selectors) => {
      const blocks = selectors.map(selector => root.querySelector(selector));
      return blocks.every(
        (block, i) =>
          block && (!i || !!(blocks[i - 1]!.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING))
      );
    }, entry.selectors);
    assert.equal(ordered, true, entry.kind);
    if (entry.kind === 'research') {
      assert.equal(await content.locator('.report-research').getAttribute('open'), '');
      assert.equal(await content.locator('.report-test-single svg').count(), 0);
      assert.equal(await content.locator('.report-test-single .test-links button').count(), 1);
    }
    assert.equal(await content.locator('.report-answer[data-role=Manager]').count(), 1);
    assert.equal(await content.locator('.report-answer[data-role=Observer]').count(), 1);
    for (const width of [390, 320]) {
      await page.setViewportSize({width, height: 820});
      assert.ok(await page.locator('#reportDialog').evaluate(el => el.scrollWidth <= el.clientWidth + 1), entry.kind);
    }
    const snapshot = exportSnapshot(runtime.db, state.id);
    assert.ok(snapshot);
    const document = reportDocument(snapshot.report, snapshot.files);
    assert.equal(document.layout, entry.kind);
    const ids = document.sections.map(section => section.id);
    assert.ok(
      entry.sections.every((id, i) => ids.includes(id) && (!i || ids.indexOf(entry.sections[i - 1]) < ids.indexOf(id))),
      entry.kind
    );
    assert.ok(ids.includes('cost') && ids.includes('manager') && ids.includes('observer'));
    // Export the same content via the public PDF endpoint.
    const response = await fetch(base + (await page.getAttribute('#savePdf', 'href')));
    assert.equal(response.status, 200);
    const pdf = Buffer.from(await response.arrayBuffer());
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    if (process.env.FR_REPORT_SHOTS) {
      const {writeFile} = await import('node:fs/promises');
      await writeFile(process.env.FR_REPORT_SHOTS + '-' + entry.kind + '.pdf', pdf);
    }
  }
});

test('追加改善が中断した報告では前の反復の確認画像だけを明示して表示します', async t => {
  const {provider} = await fakeProvider();
  const complete = provider.complete.bind(provider);
  provider.complete = async call => {
    if (call.task === 'T2' && call.adjustments) throw Object.assign(Error('service unavailable'), {status: 503});
    return complete(call);
  };
  const {page, base, runtime} = await dashboard(t, {provider, runner: undefined, pace: 0});
  const state = await runtime.wait(
    runtime.start({
      mission: '来場者数のカウンターアプリを作成してください。',
      fault: false,
      iterations: 3,
      budget: 1000000
    })
  );
  assert.equal(state.status, 'failed');
  const snapshot = exportSnapshot(runtime.db, state.id);
  assert.ok(snapshot?.report.retained?.preview);
  assert.equal(snapshot.report.retained.iteration, 1);
  assert.ok(snapshot.files['preview.png']);
  assert.equal(snapshot.report.iteration, 2);
  const doc = reportDocument(snapshot.report, snapshot.files);
  assert.match(doc.sections.find(section => section.id === 'screen')?.heading ?? '', /直前の合格版.*反復 1/);
  await page.goto(base + '/?run=' + state.id);
  await page.click('#reportSummary');
  const view = page.locator('#reportContent');
  assert.equal(await view.getAttribute('data-layout'), 'status');
  const image = view.locator('.retained-output img');
  await image.waitFor();
  assert.match((await image.getAttribute('src')) ?? '', /\/1\/1\/preview\.png$/);
  assert.match((await image.getAttribute('alt')) ?? '', /反復 1.*現在の反復の成果物ではありません/);
  assert.equal(await view.locator('.report-compare').count(), 0);
});
