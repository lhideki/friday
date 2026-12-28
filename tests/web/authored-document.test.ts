import assert from 'node:assert/strict';
import test from 'node:test';
import {writeFile} from 'node:fs/promises';
import {dashboard} from '../fixtures/dashboard.ts';
import {fakeProvider, searchResponse} from '../fixtures/research-fixture.ts';
import {expectValue} from '../fixtures/assertions.ts';

test('Reporter の報告書を調査本文とは別に表示し、表・比較グラフ・流れ図を PDF として保存します', async t => {
  const document = {
    title: '二つの方式の比較',
    summary: '試験資料では方式Aが10秒、方式Bが20秒です。結果の条件を確認してから選択してください。',
    sections: [
      {
        kind: 'chart',
        heading: '処理時間の比較',
        sources: ['research-1'],
        unit: '秒',
        items: [
          {name: '方式A', value: '10', source: 'research-1', quote: '方式A 10 秒'},
          {name: '方式B', value: '20', source: 'research-1', quote: '方式B 20 秒'}
        ]
      },
      {
        kind: 'table',
        heading: '選択肢の整理',
        sources: ['research-1'],
        columns: ['方式', '特徴', '確認点'],
        rows: [
          ['方式A', '短い処理時間', '測定条件を照合します。'],
          ['方式B', '長い処理時間', '測定条件を照合します。']
        ]
      },
      {
        kind: 'flow',
        heading: '確認手順',
        sources: ['research-1'],
        items: ['測定条件をそろえます。', '同じ条件で比較します。', '選択理由を記録します。']
      }
    ]
  };
  const {provider, chats} = await fakeProvider(
    () => {
      const reply = searchResponse();
      const message = reply.output[1].content![0];
      message.text = '試験結果: 方式A 10 秒、方式B 20 秒。[1]';
      message.annotations![0].start_index = message.text.indexOf('[');
      message.annotations![0].end_index = message.text.length;
      return reply;
    },
    {REPORTER: {note: '試験資料を照合してください。', document: JSON.stringify(document)}}
  );
  const {runtime, base, page} = await dashboard(t, {provider, pace: 0});
  const state = await runtime.wait(
    runtime.start({
      mission: '公開資料を Web 検索して要点を調査',
      languageRoles: true,
      budget: 1000000,
      iterations: 1
    })
  );
  assert.equal(state.status, 'completed');
  assert.equal(chats.filter(call => call.task === 'REPORTER').length, 1);
  await page.goto(base + '/?run=' + state.id);
  await page.click('#reportSummary');
  const view = page.locator('.report-authored');
  await view.waitFor();
  assert.match(await view.innerText(), /二つの方式の比較/);
  assert.equal(await view.locator('meter').count(), 2);
  assert.equal(await view.locator('table tbody tr').count(), 2);
  assert.equal(await view.locator('.report-flow li').count(), 3);
  assert.equal(await page.locator('.report-research .research-report').count(), 1);
  await page.setViewportSize({width: 1440, height: 900});
  const prefix = process.env.FR_DOCUMENT_SHOTS;
  if (prefix) await page.locator('#reportDialog').screenshot({path: prefix + '.png'});
  for (const width of [390, 320]) {
    await page.setViewportSize({width, height: 820});
    assert.ok(await page.locator('#reportDialog').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  }
  const pdf = await fetch(base + expectValue(await page.getAttribute('#savePdf', 'href')));
  assert.equal(pdf.status, 200);
  const bytes = Buffer.from(await pdf.arrayBuffer());
  assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
  if (prefix) await writeFile(prefix + '.pdf', bytes);
});

test('Reporter が指定した実際の検査画面を報告書の指定箇所に配置し、元の検査結果を残します', async t => {
  const {provider, chats} = await fakeProvider(undefined, {
    REPORTER: {
      note: '実際の検査画面を確認してください。',
      document: JSON.stringify({
        title: '成果物の利用イメージ',
        summary: '検査で取得した画面を掲載します。',
        sections: [{heading: '操作画面', kind: 'asset', asset: 'capture', sources: ['capture']}]
      })
    }
  });
  const {runtime, base, page} = await dashboard(t, {provider, runner: undefined, pace: 0});
  const state = await runtime.wait(
    runtime.start({
      mission: '来場者数のカウンターアプリを作成してください。追加査読は不要です。',
      languageRoles: true,
      budget: 1000000,
      iterations: 1
    })
  );
  assert.equal(state.status, 'completed');
  assert.match(expectValue(chats.find(call => call.task === 'REPORTER')).prompt, /"id":"capture"/);
  await page.goto(base + '/?run=' + state.id);
  await page.click('#reportSummary');
  const capture = page.locator('.report-authored .report-gallery img');
  await capture.first().waitFor();
  assert.match((await capture.first().getAttribute('src')) ?? '', /\/preview\.png$/);
  assert.equal(await page.locator('.report-overview .report-gallery').count(), 0);
  assert.ok(await page.locator('.report-results').isVisible());
  const md = await fetch(base + expectValue(await page.getAttribute('#saveReport', 'href')));
  assert.match(await md.text(), /## 操作画面[\s\S]*\[friday-screen\]/);
});
