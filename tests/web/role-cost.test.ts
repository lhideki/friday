import assert from 'node:assert/strict';
import test from 'node:test';
import {dashboard} from '../fixtures/dashboard.ts';
import {money} from '../../src/shared/metrics.ts';

test('11役割の費用を同じ文字サイズと共通スケールで比較できます', async t => {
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
  const card = page.locator('#metrics .role-cost-card');
  await card.locator('.role-cost-row').last().waitFor();
  assert.equal(await card.locator('.role-cost-row').count(), 11);
  assert.deepEqual(
    await card.locator('.role-cost-amount').allTextContents(),
    items.map(row => money(row.cost))
  );
  assert.match(await card.innerText(), new RegExp('合計 \\$' + (state.cost / 1e6).toFixed(6)));
  for (const width of [1440, 800, 390, 320]) {
    await page.setViewportSize({width, height: 900});
    assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth));
    const geometry = await card.locator('.role-cost-row').evaluateAll(rows =>
      rows.map(row => {
        const label = row.querySelector('b')!;
        const track = row.querySelector('.role-cost-track')!;
        const bar = row.querySelector('.role-cost-bar')!;
        return {
          font: parseFloat(getComputedStyle(label).fontSize),
          fraction: bar.getBoundingClientRect().width / track.getBoundingClientRect().width,
          height: row.getBoundingClientRect().height
        };
      })
    );
    for (const [i, row] of geometry.entries()) {
      assert.equal(row.font, 13);
      assert.ok(row.height >= 32);
      assert.ok(Math.abs(row.fraction - items[i].cost / items[0].cost) < 0.01);
    }
  }
  await page.setViewportSize({width: 1440, height: 900});
  if (process.env.FR_COST_MANY) await card.screenshot({path: process.env.FR_COST_MANY});
});
