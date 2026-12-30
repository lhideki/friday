import assert from 'node:assert/strict';
import type {TestContext} from 'node:test';
import type {Page} from 'playwright';
import {chromium} from 'playwright';
import type {RuntimeOptions} from '../../src/contracts/index.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {createDashboard} from '../../src/server/server.ts';
import {listen} from './http.ts';

export const runner = async () => [{name: '画面', target: 'T2', ok: true}];
export async function estimate(page: Page) {
  await page.click('#plan');
  await page.locator('#showBudget:enabled').waitFor();
  assert.equal(await page.getAttribute('.setup', 'aria-busy'), 'false');
}
// Wait for the confirmed run itself before measuring how long the browser
// takes to render its final state. Use only with a fresh dashboard.
export async function confirmOnlyRun(page: Page, base: string, runtime: Runtime) {
  const launch = page.waitForResponse(res => res.url() === base + '/api/runs' && res.request().method() === 'POST');
  await page.click('#confirmRun');
  const accepted = await launch;
  assert.equal(accepted.status(), 201);
  const {id} = await accepted.json();
  assert.deepEqual(
    runtime.list().map(run => run.id),
    [id]
  );
  return runtime.wait(id);
}
export async function dashboard(t: TestContext, options: RuntimeOptions = {}) {
  const runtime = new Runtime({dir: ':memory:', runner, pace: 30, ...options});
  t.after(() => runtime.close());
  const server = createDashboard(runtime);
  const base = await listen(server, t);
  const browser = await chromium.launch({chromiumSandbox: true});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  return {page, runtime, base};
}
