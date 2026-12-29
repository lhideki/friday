import assert from 'node:assert/strict';
import test from 'node:test';
import {chromium, type Browser} from 'playwright';
import {Runtime} from '../../src/runtime/runtime.ts';
import {createDashboard} from '../../src/server/server.ts';
import {listen} from '../fixtures/http.ts';
import {fakeProvider, generationRequest} from '../fixtures/research-fixture.ts';
import {isolatedPage} from '../../src/tools/verification/browser.ts';

for (const [strategy, stage] of [
  ['single', 'context'],
  ['hierarchical', 'page'],
  ['hierarchical', 'launch'],
  ['hierarchical', 'unsettled']
] as const) {
  test('検査の準備失敗は制作者の不合格や再制作の理由にしません (' + strategy + ', ' + stage + ')', async t => {
    const unknown = stage === 'unsettled';
    const {provider, chats} = await fakeProvider(undefined, {}, undefined, (_url, init) => {
      if (unknown && generationRequest(init).task === 'Q1') throw Error('UNKNOWN_METER');
      return undefined;
    });
    const runtime = new Runtime({dir: ':memory:', pace: 0, provider});
    t.after(() => runtime.close());
    const base = await listen(createDashboard(runtime), t);
    const unavailable = () => {
      throw Error('PRIVATE_BROWSER_DETAIL');
    };
    const close = t.mock.fn(async () => {});
    const launch = t.mock.method(chromium, 'launch', async () => {
      if (stage === 'launch') unavailable();
      return {
        close,
        async newContext() {
          if (stage === 'context') unavailable();
          return {async routeWebSocket() {}, async route() {}, newPage: unavailable};
        }
      } as unknown as Browser;
    });
    const response = await fetch(base + '/api/runs', {
      method: 'POST',
      headers: {'content-type': 'application/json', 'x-friday': '1'},
      body: JSON.stringify({
        mission: '来場者数のカウンターアプリを作成してください。',
        confirm: true,
        live: true,
        budget: 1000000,
        iterations: 3,
        strategy,
        allowJoins: strategy !== 'single'
      })
    });
    assert.equal(response.status, 201);
    const {id} = await response.json();
    const state = await runtime.wait(id);
    const {events} = runtime.read(id);
    assert.equal(state.plan.resolved, strategy);
    assert.equal(launch.mock.callCount(), 1);
    assert.equal(close.mock.callCount(), stage === 'launch' ? 0 : 1);
    assert.equal(state.status, 'failed');
    assert.equal(state.iteration, 1);
    assert.deepEqual(state.inflight, unknown ? ['Q1'] : []);
    if (unknown) {
      const sent = events.findLast(e => e.type === 'model_call' && e.task === 'Q1');
      assert.ok(sent?.cap);
      assert.equal(state.reserved, sent.cap);
    } else assert.equal(state.reserved, 0);
    assert.ok(state.cost > 0);
    assert.equal(
      state.cost,
      events.reduce((n, e) => n + (e.type === 'usage' ? (e.cost ?? 0) : 0), 0)
    );
    assert.ok(!events.some(e => e.type === 'retry'));
    assert.equal(chats.filter(c => c.task === 'T2').length, 1);
    assert.ok(!events.some(e => e.type === 'model_call' && /^U\d+$/.test(e.task ?? '')));
    const rows = runtime.observations.db.prepare("SELECT passed FROM calls WHERE run=? AND task='T2'").all(id);
    assert.deepEqual(
      rows.map(row => row.passed),
      [null]
    );
    assert.equal(events.at(-1)?.type, 'error');
    assert.match(events.at(-1)!.text, unknown ? /未精算/ : /Chromium.*操作試験/);
    const audit = await fetch(base + '/api/runs/' + id + '/audit');
    assert.equal(audit.status, 200);
    assert.ok(!(await audit.text()).includes('PRIVATE_BROWSER_DETAIL'));
  });
}

test('成果物をブラウザーに渡した後の操作エラーは検査結果として扱います', async () => {
  const errors: Error[] = [];
  const actionError = Error('操作を完了できません');
  await isolatedPage(
    {'spec.json': JSON.stringify({extension: 'html'}), 'artifact.txt': '<!doctype html><title>操作画面</title>'},
    undefined,
    async page => {
      assert.equal(await page.title(), '操作画面');
      throw actionError;
    },
    error => errors.push(error)
  );
  assert.deepEqual(errors, [actionError]);
});
