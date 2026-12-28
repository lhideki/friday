import assert from 'node:assert/strict';
import test from 'node:test';
import {dashboard} from '../fixtures/dashboard.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';
import {documentProse} from '../../src/shared/document-prose.ts';

const table = [
  '| 評価軸 | 方式A | 方式B |',
  '|---|---|---|',
  '| 信頼性 | 設計と仕様の対応関係を逐一照合して全体を詳細に確認する必要があるため、実行前に確認条件を明示します。 | 比較条件を記録し、独立検査を行う事で不備を発見する機会を増やします。 |'
].join('\n');
const prose =
  '全体の確認を進める際には事前に評価条件を取り決め、各方式で測定した条件を記録し、独立した確認者が結果を照合できるようにし、異なる環境での試験結果を同じ条件にそろえて比較し、確認できなかった項目は未確認として明示し、導入の判断に必要な根拠を全員が確認できる形で整理してください。';
const sections = [{heading: '比較条件', body: prose + '\n\n' + table}];

test('読みやすさの追加反復でも比較表を崩さず報告画面に表示します', async t => {
  const {provider, chats} = await fakeProvider(undefined, {
    T1: {title: '比較報告', summary: '方式を比較します。', points: ['条件を確認します。']},
    T2: {sections: [{heading: '比較', body: '概要を確認します。'}]},
    T3: {points: ['独立検査を行います。']},
    T4: {title: '比較報告', summary: '方式を比較します。', sections},
    adjustment: {reading: 'paragraph'}
  });
  const {runtime, base, page} = await dashboard(t, {provider, pace: 0});
  const state = await runtime.wait(
    runtime.start({
      mission: '方式Aと方式Bの特徴を比較する報告書を作成してください。',
      live: true,
      budget: 1000000,
      iterations: 3,
      fault: false
    })
  );
  assert.equal(state.status, 'completed');
  const original = JSON.parse(runtime.textFiles(state.id, state.rev, 1)['answer.json']);
  const final = JSON.parse(runtime.textFiles(state.id, state.rev, state.iteration)['answer.json']);
  assert.ok(chats.filter(c => c.task === 'T4').length > 1);
  assert.ok(
    state.qualityHistory?.some(h => h.accepted),
    JSON.stringify(state.qualityHistory)
  );
  await page.goto(base + '/?run=' + state.id);
  await page.click('#reportSummary');
  const article = page.locator('#reportDialog .written-answer .answer-prose');
  await article.waitFor();
  await page.setViewportSize({width: 1440, height: 900});
  if (process.env.FR_READING_BASELINE) {
    await article.screenshot({path: process.env.FR_READING_BASELINE});
    assert.equal(await article.locator('table').count(), 0);
    return;
  }
  assert.deepEqual(
    documentProse(final.sections[0].body).filter(p => p.kind === 'table'),
    documentProse(original.sections[0].body).filter(p => p.kind === 'table')
  );
  assert.ok(final.sections[0].body.includes(table));
  assert.notEqual(final.sections[0].body, original.sections[0].body);
  assert.equal(await article.locator('table tbody tr').count(), 1);
  if (process.env.FR_READING_AFTER) await article.screenshot({path: process.env.FR_READING_AFTER});
  await page.setViewportSize({width: 390, height: 820});
  assert.ok(await page.locator('#reportDialog').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
});
