import test from 'node:test';
import assert from 'node:assert/strict';
import {dashboard} from '../fixtures/dashboard.ts';
import {fakeProvider, searchResponse} from '../fixtures/research-fixture.ts';

const text = '導入条件を確認します。独立検査が必要です。これらを踏まえて判断します。';
const first = '導入条件を確認します。独立検査が必要です。';
const second = '独立検査が必要です。これらを踏まえて判断します。';

test('引用注釈が本文の範囲を示す場合にも調査結果の原文を欠落させません', async t => {
  const {provider} = await fakeProvider(() => {
    const response = searchResponse();
    const message = response.output[1].content![0];
    message.text = text;
    message.annotations = [
      {type: 'url_citation', url: 'https://example.com/a', title: '資料A', start_index: 0, end_index: first.length},
      {
        type: 'url_citation',
        url: 'https://example.com/b',
        title: '資料B',
        start_index: text.indexOf(second),
        end_index: text.length
      }
    ];
    return response;
  });
  const {runtime, base, page} = await dashboard(t, {provider, pace: 0});
  const state = await runtime.wait(
    runtime.start({mission: '公開資料を Web 検索して要点を調査', live: true, budget: 1000000, iterations: 1})
  );
  assert.equal(state.status, 'completed');
  await page.goto(base + '/?run=' + state.id);
  await page.click('#reportSummary');
  const panel = page.locator('#reportDialog .research-report p').first();
  await panel.locator('a').first().waitFor();
  await page.setViewportSize({width: 1440, height: 900});
  if (process.env.FR_CITATION_BASELINE) {
    await panel.locator('..').screenshot({path: process.env.FR_CITATION_BASELINE});
    assert.doesNotMatch(await panel.innerText(), /独立検査が必要です/);
    return;
  }
  const content = await panel.evaluate(el => {
    const copy = el.cloneNode(true) as HTMLElement;
    for (const a of copy.querySelectorAll('a')) a.remove();
    return copy.textContent;
  });
  assert.equal(content, text);
  assert.deepEqual(await panel.locator('a').evaluateAll(els => els.map(a => (a as HTMLAnchorElement).href)), [
    'https://example.com/a',
    'https://example.com/b'
  ]);
  if (process.env.FR_CITATION_AFTER) await panel.locator('..').screenshot({path: process.env.FR_CITATION_AFTER});
  const md = await fetch(base + (await page.getAttribute('#saveReport', 'href')));
  const report = await md.text();
  assert.match(report, /独立検査が必要です。/);
  // Even a malformed citation in an older saved artifact must not hide the
  // source text or activate an unsafe destination.
  await page.route('**/research-1.json', async route => {
    const res = await route.fetch();
    const data = await res.json();
    await route.fulfill({
      response: res,
      json: {
        ...data,
        citations: [data.citations[1], null, {start: 0, end: 4, url: 'javascript:alert(1)'}, data.citations[0]]
      }
    });
  });
  await page.reload();
  await page.click('#reportSummary');
  const restored = page.locator('#reportDialog .research-report p').first();
  await restored.locator('a').first().waitFor();
  assert.equal(await restored.locator('a').count(), 2);
  assert.equal(
    await restored.evaluate(el => {
      const copy = el.cloneNode(true) as HTMLElement;
      for (const a of copy.querySelectorAll('a')) a.remove();
      return copy.textContent;
    }),
    text
  );
});
