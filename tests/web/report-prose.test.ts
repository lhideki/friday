import assert from 'node:assert/strict';
import test from 'node:test';
import {dashboard} from '../fixtures/dashboard.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';
import {exportSnapshot} from '../../src/reporting/report-files.ts';
import {reportDocument} from '../../src/reporting/report-export.ts';
import {expectValue} from '../fixtures/assertions.ts';

const raw = [
  '次の条件で比較します。',
  '',
  '| 評価軸 | 方式A | 方式B |',
  '|---|---|---|',
  '| 信頼性 | 確認しやすいが、',
  '再検査は必要です。 | 相互確認が可能ですが、',
  '統合が必要です。 |',
  '| 費用 | <img src=x onerror=alert(1)> | ![x](https://invalid.example) |',
  '',
  '結果を確認してください。'
].join('\n');
const sections = [{heading: '方式の比較', body: raw}];

test('保存済みの文書本文に埋め込まれた表を、画面と報告書で同じように整形します', async t => {
  const {provider} = await fakeProvider(undefined, {
    T1: {title: '比較報告', summary: '条件を比較します。', points: ['費用と信頼性を比較します。']},
    T2: {sections},
    T3: {points: ['確認条件を整理します。']},
    T4: {title: '比較報告', summary: '条件を比較します。', sections},
    REPORTER: {
      note: '比較条件を確認してください。',
      document: JSON.stringify({
        title: '比較の報告',
        summary: '比較条件を確認します。',
        sections: [
          {
            kind: 'text',
            heading: '比較結果',
            body: raw.replace('https://invalid.example', '画像参照'),
            sources: ['answer']
          }
        ]
      })
    }
  });
  const {runtime, base, page} = await dashboard(t, {provider, pace: 0});
  const state = await runtime.wait(
    runtime.start({
      mission: '方式Aと方式Bの特徴を比較する報告書を作成してください。',
      languageRoles: true,
      live: true,
      budget: 1000000,
      iterations: 1
    })
  );
  assert.equal(state.status, 'completed');
  await page.goto(base + '/?run=' + state.id);
  await page.click('#reportSummary');
  const original = page.locator('#reportDialog .written-answer .answer-prose');
  await original.waitFor();
  if (process.env.FR_PROSE_BASELINE) {
    await page.setViewportSize({width: 1440, height: 900});
    await original.screenshot({path: process.env.FR_PROSE_BASELINE});
    assert.match(await original.innerText(), /\| 評価軸 \|/);
    return;
  }
  const table = original.locator('.prose-table table');
  await table.waitFor();
  assert.deepEqual(await table.locator('th').allTextContents(), ['評価軸', '方式A', '方式B']);
  assert.deepEqual(await table.locator('tbody tr').first().locator('td').allTextContents(), [
    '信頼性',
    '確認しやすいが、 再検査は必要です。',
    '相互確認が可能ですが、 統合が必要です。'
  ]);
  assert.equal(await original.locator('img,script,a').count(), 0);
  assert.match(await original.innerText(), /結果を確認してください。/);
  const authored = page.locator('.report-authored .prose-table table');
  await authored.waitFor();
  assert.equal(await authored.locator('tbody tr').count(), 2);
  await page.setViewportSize({width: 1440, height: 900});
  if (process.env.FR_PROSE_AFTER) await original.screenshot({path: process.env.FR_PROSE_AFTER});
  for (const width of [390, 320]) {
    await page.setViewportSize({width, height: 820});
    assert.ok(await page.locator('#reportDialog').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  }
  const snapshot = expectValue(exportSnapshot(runtime.db, state.id));
  const doc = reportDocument(snapshot.report, snapshot.files);
  for (const id of ['answer-detail', 'authored-0']) {
    const blocks = doc.sections.find(section => section.id === id)?.blocks;
    assert.ok(
      blocks?.some(block => block.kind === 'table' && block.rows.length === 2),
      id
    );
  }
  const md = await fetch(base + expectValue(await page.getAttribute('#saveReport', 'href')));
  const markdown = await md.text();
  assert.match(markdown, /\| 評価軸 \| 方式A \| 方式B \|/);
  assert.doesNotMatch(markdown, /(?<!\\)<img src=x|!\[x\]\(/);
  assert.match(markdown, /\\<img src=x/);
  const pdf = await fetch(base + expectValue(await page.getAttribute('#savePdf', 'href')));
  assert.equal(pdf.status, 200);
  assert.equal(
    Buffer.from(await pdf.arrayBuffer())
      .subarray(0, 5)
      .toString(),
    '%PDF-'
  );
});
