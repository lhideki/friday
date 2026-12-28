import assert from 'node:assert/strict';
import test from 'node:test';
import {dashboard} from '../fixtures/dashboard.ts';
import {money} from '../../src/shared/metrics.ts';
import {roleCostDonut, roleCostShare} from '../../src/shared/charts.ts';

test('11役割の構成比を元の4カード配置で比較し、全額・比率をReporterで確認できます', async t => {
  const {runtime, page, base} = await dashboard(t, {pace: 0});
  const id = runtime.start({fault: false, iterations: 1, budget: 1000000});
  const state = await runtime.wait(id);
  assert.equal(state.status, 'completed');
  assert.ok(state.report);
  // Expand the completed mock checkpoint to the role count in the reported UI issue.
  const roles = [
    'Manager',
    'Researcher',
    'Reporter',
    'Observer',
    'Worker',
    'ToolMaker',
    'Verifier',
    'Analyst',
    'UserReviewer',
    'Reviewer',
    'Router'
  ];
  const cost = Math.floor(state.cost / 66);
  const items = roles.map((role, i) => ({role, cost: cost * (11 - i) + (!i ? state.cost % 66 : 0)}));
  runtime.db
    .prepare("UPDATE events SET data=json_set(data,'$.report.metrics.roles',json(?)) WHERE run=? AND seq=?")
    .run(JSON.stringify(items), id, state.seq);
  await page.goto(base + '/?run=' + id);
  const card = page.locator('#metrics .chart-card').filter({hasText: '役割別の費用'});
  await card.locator('svg').waitFor();
  await page.setViewportSize({width: 1440, height: 900});
  if (process.env.FR_DONUT_BEFORE) {
    await page.locator('#metrics').screenshot({path: process.env.FR_DONUT_BEFORE});
    return;
  }
  assert.deepEqual(await page.locator('#metrics .chart-card strong').allTextContents(), [
    '作業の進捗',
    '累積費用',
    '役割別の費用',
    '反復ごとの合格数'
  ]);
  const total = items.reduce((sum, row) => sum + row.cost, 0);
  const shares = [
    ...items.slice(0, 3).map(row => row.cost),
    items.slice(3).reduce((sum, row) => sum + row.cost, 0)
  ].map(cost => (100 * cost) / total);
  const segments = await card
    .locator('.role-cost-slice')
    .evaluateAll(nodes => nodes.map(n => Number(n.getAttribute('stroke-dasharray')!.split(' ')[0])));
  assert.equal(segments.length, 4);
  assert.ok(segments.every((share, i) => Math.abs(share - shares[i]) < 0.000001));
  assert.ok(Math.abs(segments.reduce((sum, share) => sum + share, 0) - 100) < 0.000001);
  assert.match((await card.locator('svg').getAttribute('aria-label')) ?? '', /Router/);
  assert.match((await card.locator('svg').textContent()) ?? '', /その他 \(8\)/);
  assert.ok((await card.innerText()).includes('合計 ' + money(state.cost)));
  for (const width of [1440, 800, 390, 320]) {
    await page.setViewportSize({width, height: 900});
    const boxes = await page.locator('#metrics .chart-card').evaluateAll(cards =>
      cards.map(el => ({
        x: el.getBoundingClientRect().x,
        y: el.getBoundingClientRect().y,
        height: el.getBoundingClientRect().height
      }))
    );
    assert.equal(new Set(boxes.map(b => b.y)).size, width > 1100 ? 1 : width > 560 ? 2 : 4);
    assert.ok(boxes.every(b => b.height < 200));
    assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth));
  }
  await page.setViewportSize({width: 1440, height: 900});
  if (process.env.FR_DONUT_AFTER) await page.locator('#metrics').screenshot({path: process.env.FR_DONUT_AFTER});
  await card.click();
  const details = page.locator('#reportContent .role-cost-card');
  await details.locator('.role-cost-row').last().waitFor();
  assert.equal(await details.locator('.role-cost-row').count(), 11);
  assert.deepEqual(
    await details.locator('.role-cost-amount').allTextContents(),
    items.map(row => money(row.cost))
  );
  assert.deepEqual(
    await details.locator('.role-cost-share').allTextContents(),
    items.map(row => roleCostShare(row.cost, total))
  );
  for (const width of [1440, 800, 390, 320]) {
    await page.setViewportSize({width, height: 900});
    assert.ok(await details.evaluate(el => el.scrollWidth <= el.clientWidth));
    const geometry = await details.locator('.role-cost-row').evaluateAll(rows =>
      rows.map(row => {
        const track = row.querySelector('.role-cost-track')!;
        const bar = row.querySelector('.role-cost-bar')!;
        return bar.getBoundingClientRect().width / track.getBoundingClientRect().width;
      })
    );
    for (const [i, fraction] of geometry.entries()) assert.ok(Math.abs(fraction - items[i].cost / total) < 0.01);
  }
  await page.setViewportSize({width: 1440, height: 900});
  if (process.env.FR_DONUT_DETAIL) await details.screenshot({path: process.env.FR_DONUT_DETAIL});
});

test('ドーナツは0円・1役割・少額の比率を正しく表します', () => {
  assert.equal(roleCostDonut(undefined), undefined);
  assert.equal(roleCostShare(0, 0), '—');
  assert.equal(roleCostShare(1, 1000000), '<0.1%');
  const zero = roleCostDonut([{role: 'Manager', cost: 0}])!;
  assert.match(zero.svg, /費用なし/);
  assert.doesNotMatch(zero.svg, /role-cost-slice|NaN|Infinity/);
  const single = roleCostDonut([{role: 'Manager', cost: 100}])!;
  assert.match(single.svg, /stroke-dasharray="100 0"/);
  assert.match(single.label, /Manager.*100%/);
  const four = roleCostDonut([
    {role: 'A', cost: 4},
    {role: 'B', cost: 3},
    {role: 'C', cost: 2},
    {role: 'D', cost: 1}
  ])!;
  assert.equal(four.svg.match(/role-cost-slice/g)?.length, 4);
  assert.doesNotMatch(four.svg, /その他/);
});
