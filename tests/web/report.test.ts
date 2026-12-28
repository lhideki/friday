import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import type {RunEvent} from '../../src/contracts/index.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {providerWithMissingDueDate} from '../fixtures/bilingual-fixture.ts';
import {dashboard} from '../fixtures/dashboard.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

test('採用した改善だけを同じ幅の画面で比較し、検査時点に戻ると後の画像を表示しません', async t => {
  const {provider} = await fakeProvider(undefined, {
    QUESTION: {known: false, answer: '記録を参照します。', sources: []}
  });
  const {base, page, runtime} = await dashboard(t, {runner: undefined, provider, pace: 0});
  const s = await runtime.wait(
    runtime.start({mission: '来場者数のカウンターアプリを作成してください。', budget: 1000000, iterations: 3})
  );
  assert.equal(s.status, 'completed');
  assert.equal(s.iteration, 2);
  assert.ok(s.report?.brief?.comparison && s.qualityHistory);
  assert.equal(s.report.brief.comparison.iteration, 1);
  const {events} = runtime.read(s.id);
  assert.ok(events.filter(e => e.report?.status !== 'completed').every(e => !e.report?.brief?.comparison));
  await page.goto(base + '/?run=' + s.id);
  await page.click('#reportSummary');
  assert.ok(await page.isHidden('#forecast'));
  const pair = page.locator('.report-compare');
  assert.match(await pair.innerText(), /押しやすく/);
  const images = await pair.locator('img').evaluateAll((imgs: HTMLImageElement[]) =>
    Promise.all(
      imgs.map(async img => {
        await img.decode();
        return [new URL(img.src).pathname, img.naturalWidth, img.naturalHeight];
      })
    )
  );
  assert.deepEqual(
    images,
    [1, 2].map(i => ['/apps/' + s.id + '/1/' + i + '/mobile.png', 390, 780])
  );
  const md = await (await fetch(base + (await page.getAttribute('#saveReport', 'href')))).text();
  for (const [key, i] of [
    ['before', 1],
    ['mobile', 2]
  ] as const) {
    const source = Buffer.from(runtime.files(s.id, 1, i)['mobile.png']).toString('base64');
    assert.ok(md.includes('[friday-' + key + ']: data:image/png;base64,' + source));
    assert.equal(md.split('[friday-' + key + ']:').length, 2);
  }
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({width, height: 844});
    assert.ok(await pair.evaluate(el => el.scrollWidth <= el.clientWidth));
  }
  await page.click('#askReporter');
  for (const [question, answer] of [
    ['改善前の画面と何が変わりましたか？', /反復 1 と反復 2.*押しやすく/],
    ['評価のグラフの読み方は？', /丸印は改善前の点数.*75 点/],
    [
      '改善の追加費用はいくらですか？',
      new RegExp('合格後の追加評価と改善に計 \\$' + (s.qualityHistory[0].cost / 1e6).toFixed(6))
    ]
  ] as const) {
    await page.getByRole('button', {name: question, exact: true}).click();
    assert.equal(await page.inputValue('#questionText'), question);
    await page.click('#sendQuestion');
    const card = page.locator('#questionLog article').filter({hasText: question});
    assert.match(await card.innerText(), answer);
    assert.doesNotMatch(await card.innerText(), /Reporter \/ 報告担当 →/);
  }
  await page.click('#askReporter');
  await page.locator('#reportContent .test-links button').first().click();
  await page.click('#reportSummary');
  assert.equal(await page.locator('#reportContent figure').count(), 0);
  assert.equal(await pair.count(), 0);
});

test('実ブラウザで動的な参加・個体数と両者へのヒアリングを報告し、費用と履歴を同期します', async t => {
  const provider = await providerWithMissingDueDate();
  const {base, page, runtime} = await dashboard(t, {provider, runner: undefined, pace: 0});
  const mission =
    '公式資料・導入事例・制約を Web 検索し、日英対応の一般的なタスク管理ツールを作成してください。利用者の観点で初回入力、誤操作の取り消し、スマホでの使いやすさも評価してください。';
  const id = runtime.start({mission, budget: 1000000, iterations: 2});
  const s = await runtime.wait(id);
  assert.equal(s.status, 'completed');
  const {events} = runtime.read(id);
  assert.equal(s.reports.length, 16);
  assert.equal(s.userChecks.length, 5);
  assert.ok(s.userChecks.every(c => c.ok));
  const before = events.find(e => e.task === 'U2' && e.support);
  assert.ok(before?.support?.checks);
  assert.ok(before.support.checks.some(c => !c.ok));
  assert.ok(s.report);
  assert.equal(s.report.manager.participants, 11);
  assert.equal(s.report.observer.spent, s.cost);
  assert.equal(s.report.observer.remaining, s.plan.config.budget - s.cost);
  assert.equal(s.report.manager.done, 13);
  await page.goto(base + '/?run=' + id);
  await page.locator('#reportSummary').waitFor();
  assert.equal(await page.locator('#metrics svg[role=img]').count(), 3);
  const roleCosts = page.locator('#metrics .role-cost-card');
  const expectedRoles = s.report.metrics?.roles?.toSorted((a, b) => b.cost - a.cost) ?? [];
  assert.ok(expectedRoles.length >= 6);
  assert.equal(await roleCosts.locator('.role-cost-row').count(), expectedRoles.length);
  assert.deepEqual(
    await roleCosts.locator('.role-cost-amount').allTextContents(),
    expectedRoles.map(row => '$' + (row.cost / 1e6).toFixed(6))
  );
  for (const width of [1440, 800, 390, 320]) {
    await page.setViewportSize({width, height: 900});
    assert.ok(await roleCosts.evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.ok(
      await roleCosts.locator('.role-cost-row').evaluateAll(rows =>
        rows.every(row => {
          const label = row.querySelector('b')!;
          const bounds = label.getBoundingClientRect();
          return (
            bounds.height >= 13 &&
            parseFloat(getComputedStyle(label).fontSize) >= 13 &&
            row.querySelector('.role-cost-track')!.getBoundingClientRect().width > 0
          );
        })
      )
    );
  }
  await page.setViewportSize({width: 1440, height: 900});
  if (process.env.FR_COST_AFTER) await roleCosts.screenshot({path: process.env.FR_COST_AFTER});
  assert.match(await page.innerText('#metrics'), /役割別の費用/);
  assert.equal(await page.locator('#result .fuzzy-reading meter').count(), 1);
  assert.equal(await page.locator('#nodes .node-ratings meter').count(), 1);
  assert.match(await page.innerText('#instances'), /11 個体 · 稼働中 0/);
  assert.match(await page.innerText('#legend'), /UserReviewer \/ 利用者視点の評価担当 ×3/);
  assert.match(await page.innerText('#legend'), /Reporter/);
  assert.equal(await page.locator('#joinSummary .admitted').count(), 5);
  assert.equal(await page.locator('#result .user-checks').count(), 3);
  assert.equal(await page.locator('[data-active].node').count(), 0);
  assert.match(await page.innerText('#reportMessage'), /16\/16.*5\/5/);
  assert.equal(await page.locator('#node-reporter .node-instruct:visible').count(), 0);
  await page.click('#node-reporter .node-select');
  await page.locator('#details').getByRole('button', {name: 'レポートを開く'}).click();
  assert.match(await page.innerText('#reportTitle'), /完了報告/);
  assert.equal(await page.locator('#reportContent .report-answer').count(), 2);
  assert.match(await page.innerText('#reportContent [data-role=Manager]'), /進みましたか/);
  assert.match(await page.innerText('#reportContent [data-role=Observer]'), /予算に問題/);
  assert.equal(await page.locator('#reportContent a[href$="result.html"]').count(), 1);
  assert.match(await page.innerText('#reportContent .report-action'), /15\/16.*4\/5.*T2.*タスク名、期限/);
  assert.equal(await page.locator('#reportContent .report-action button').count(), 2);
  await page.locator('#reportContent summary', {hasText: '調査結果と出典'}).click();
  await page.locator('#reportContent .research-report h3').first().waitFor();
  assert.equal(await page.locator('#reportContent .research-report').count(), 3);
  assert.deepEqual(
    await page
      .locator('#reportContent .research-report p a')
      .evaluateAll((links: HTMLAnchorElement[]) => links.map(a => a.href)),
    Array(3).fill('https://example.com/source')
  );
  await page.locator('#reportContent summary').click();
  const url = await page.getAttribute('#saveReport', 'href');
  const response = await fetch(base + url);
  assert.equal(response.status, 200);
  assert.match(expectValue(response.headers.get('content-disposition')), /attachment;.*\.md/);
  const markdown = await response.text();
  assert.ok(/完了報告[\s\S]*Manager[\s\S]*Observer/.test(markdown));
  assert.ok(markdown.includes('| 確認したこと | 合格 / 全件 | 結果 |'));
  assert.ok(markdown.includes('[friday-screen]: data:image/png;base64,'));
  assert.ok(markdown.includes('[friday-mobile]: data:image/png;base64,'));
  for (const name of ['ratings', 'tests', 'roles', 'trend'])
    assert.ok(markdown.includes('[friday-' + name + ']: data:image/svg+xml;base64,'));
  assert.ok(markdown.includes('[friday-chart]: data:image/svg+xml;base64,'));
  assert.equal(await page.locator('#reportContent table tbody tr').count(), 3);
  assert.deepEqual(
    await page
      .locator('#reportContent figure img')
      .evaluateAll((imgs: HTMLImageElement[]) => imgs.map(img => img.naturalWidth)),
    [1024, 390]
  );
  assert.equal(await page.locator('#reportContent .chart-grid svg[role=img]').count(), 3);
  assert.equal(await page.locator('#reportContent .role-cost-row').count(), expectedRoles.length);
  assert.deepEqual(
    await page.locator('#reportContent .role-cost-amount').allTextContents(),
    expectedRoles.map(row => '$' + (row.cost / 1e6).toFixed(6))
  );
  assert.equal(await page.locator('#reportContent .test-links button').count(), 2);
  const pdfUrl = await page.getAttribute('#savePdf', 'href');
  assert.equal(pdfUrl, url + '&format=pdf');
  assert.equal((await fetch(base + url + '&format=html')).status, 400);
  const saving = page.waitForEvent('download');
  await page.click('#savePdf');
  const pdf = await saving;
  assert.equal(pdf.suggestedFilename(), 'friday-' + id + '-E' + s.seq + '.pdf');
  const bytes = await readFile(await pdf.path());
  assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
  assert.ok(bytes.includes(Buffer.from('%%EOF')));
  assert.equal(runtime.read(id).state.seq, s.seq);
  await page.locator('#reportContent .test-links button').first().click();
  assert.ok(await page.isHidden('#reportDialog'));
  assert.match(await page.innerText('#metrics'), /19\/21/);
  assert.doesNotMatch(await page.innerText('#metrics'), /21\/21/);
  await page.click('#follow');
  await page
    .getByRole('button', {name: /役割別の費用/})
    .first()
    .click();
  assert.ok(await page.isVisible('#reportDialog'));
  await page.keyboard.press('Escape');
  await page.locator('#joinSummary .admitted', {hasText: 'UserReviewer / 利用者視点の評価担当 2/3'}).click();
  assert.match(await page.innerText('#details .user-checks'), /最初の利用手順/);
  assert.equal(await page.locator('#details .call-detail').count(), 2);
  await page.click('#node-lead .node-select');
  assert.match(await page.innerText('#details .budget-ledger'), /担当別の見積もり/);
  const active = events.find(e => e.active?.UserReviewer?.length === 3);
  // T2 holds the whole file. Recheck all perspectives when it changes,
  // before any individual reviewer happens to finish.
  const repair = events.find(e => e.iteration === 2 && e.active?.UserReviewer?.length === 3);
  const seek = async (e: RunEvent) => {
    await page.click('#follow');
    await page.click('#row-' + e.seq);
  };
  assert.ok(active);
  await seek(active);
  assert.equal(await page.locator('.node[data-active]').count(), 4);
  assert.match(await page.innerText('#instances'), /10 個体 · 稼働中 4/);
  assert.match(await page.innerText('#legend'), /UserReviewer \/ 利用者視点の評価担当 ×3/);
  await seek(before);
  await page.click('#node-usability2 .node-select');
  assert.match(await page.innerText('#details .user-checks'), /✕ 最初の利用手順/);
  await seek(expectValue(events.find(e => e.type === 'observation')));
  await page.click('#reportSummary');
  assert.match(await page.innerText('#reportContent'), /15\/16.*4\/5/);
  assert.equal(await page.locator('#reportContent a[href$="result.html"]').count(), 0);
  assert.equal(await page.locator('#reportContent .research-report').count(), 0);
  assert.equal(await page.locator('#reportContent figure').count(), 0);
  assert.doesNotMatch(
    await (await fetch(base + (await page.getAttribute('#saveReport', 'href')))).text(),
    /完了報告|16\/16|5\/5/
  );
  await page.click('#reportContent [data-role=Observer] button');
  assert.ok(await page.isHidden('#reportDialog'));
  assert.ok(repair);
  await seek(repair);
  assert.equal(await page.locator('.node[data-active]').count(), 4);
  assert.equal(await page.locator('.node[data-role="UserReviewer"][data-active]').count(), 3);
  await page.click('#reset');
  assert.equal(await page.locator('#node-usability1').count(), 0);
  assert.ok(await page.isHidden('#reportSummary'));
  assert.ok(await page.isHidden('#metrics'));
  await page.click('#follow');
  for (const width of [1510, 1024, 910, 768, 390]) {
    await page.setViewportSize({width, height: 850});
    await page.waitForFunction(() =>
      [...document.querySelectorAll<SVGPathElement>('.wire')].every(w => w.getTotalLength() > 0)
    );
    assert.ok(
      await page.evaluate(() => {
        const boxes = [...document.querySelectorAll('.node')].map(e => e.getBoundingClientRect());
        return (
          document.documentElement.scrollWidth <= innerWidth &&
          boxes.every((a, i) =>
            boxes
              .slice(i + 1)
              .every(b => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top)
          )
        );
      }),
      width + 'px'
    );
    await page.click('#reportSummary');
    assert.ok(
      await page.evaluate(
        () =>
          document.getElementById('reportDialog')!.scrollWidth <= document.getElementById('reportDialog')!.clientWidth
      ),
      width + 'px'
    );
    await page.click('#closeReport');
  }
});

test('複数行の命題を保ち、改善後の読みやすさを原稿の点数と区別して表示します', async t => {
  const mission = [
    '次の会議メモを議事録にまとめてください。',
    '来月の読書会は7月5日開催に決定しました。',
    '定員は各回120名ですので、受付票に書かれた時間を確認し、開始の15分前に入口にお越しいただき、スタッフに受付番号をお伝えください。',
    '広報担当が6月15日までに参加案内を送ります。'
  ].join('\n');
  const sections = mission
    .split('\n')
    .slice(1)
    .map((body, i) => ({heading: ['決定事項', '参加方法', '次の対応'][i], body}));
  const {provider} = await fakeProvider(undefined, {
    T1: {title: '議事録', summary: '読書会のお知らせです。', points: ['7月5日に開催します。']},
    T2: {sections},
    T3: {points: ['当日の受付時間を確認します。']},
    T4: {title: '議事録', summary: '読書会のお知らせです。', sections}
  });
  const {page, base, runtime} = await dashboard(t, {pace: 0, provider});
  const s = await runtime.wait(runtime.start({mission, budget: 1000000}));
  assert.equal(s.status, 'completed');
  await page.goto(base + '/?run=' + s.id);
  const checks = page.locator('#result .user-checks');
  await checks.first().waitFor();
  assert.equal(await page.inputValue('#mission'), mission);
  assert.match(await checks.first().innerText(), /最終回答[\s\S]*文の追いやすさ\s+100 点/);
  assert.match(
    await checks.allInnerTexts().then(items => items.slice(1).join('\n')),
    /原稿の評価[\s\S]*文の追いやすさ\s+67 点/
  );
  assert.doesNotMatch(await page.innerText('#result'), /undefined/);
  await page.setViewportSize({width: 390, height: 844});
  assert.ok(await checks.first().evaluate(el => el.scrollWidth <= el.clientWidth + 1));
});
