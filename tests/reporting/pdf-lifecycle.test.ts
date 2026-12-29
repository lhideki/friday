import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import test, {type TestContext} from 'node:test';
import {chromium, type Browser} from 'playwright';
import {exportSnapshot} from '../../src/reporting/report-files.ts';
import {reportPdf} from '../../src/reporting/report-pdf.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {createDashboard} from '../../src/server/server.ts';
import {listen} from '../fixtures/http.ts';

async function reports(t: TestContext) {
  const runtime = new Runtime({dir: ':memory:', pace: 0});
  t.after(() => runtime.close());
  const state = await runtime.wait(
    runtime.start({mission: '短い利用案内を作成してください。', budget: 500000, iterations: 1, fault: false})
  );
  assert.equal(state.status, 'completed');
  const snapshot = exportSnapshot(runtime.db, state.id);
  assert.ok(snapshot);
  return {runtime, id: state.id, ...snapshot};
}

// Interrupt the browser protocol, without changing the HTTP path or the report.
function printer(t: TestContext, stall: 'page' | 'print' | 'close') {
  const entered = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  let opened = 0;
  let closed = 0;
  let printed = 0;
  let html = '';
  async function pause(at: typeof stall) {
    if (opened !== 1 || stall !== at) return;
    entered.resolve();
    await pending.promise;
  }
  t.after(() => pending.resolve());
  t.mock.method(chromium, 'launch', async () => {
    opened++;
    return {
      async newContext() {
        return {
          async route() {},
          async newPage() {
            await pause('page');
            return {
              async setContent(content: string) {
                html = content;
              },
              async evaluate() {
                return true;
              },
              async pdf() {
                printed++;
                await pause('print');
                return Buffer.from('%PDF-test');
              }
            };
          }
        };
      },
      async close() {
        closed++;
        await pause('close');
      }
    } as unknown as Browser;
  });
  return {
    entered: entered.promise,
    release: pending.resolve,
    counts: () => ({opened, closed, printed}),
    html: () => html
  };
}

test('印刷する棒グラフは日本語の項目名と値を画像の外にテキストとして保持します', async t => {
  const {report, files} = await reports(t);
  const answer = JSON.parse(String(files['answer.json']));
  answer.comparison = {
    title: '件数の内訳',
    scale: 2000,
    items: [
      {name: '西<&>', value: 1250},
      {name: '東', value: 0}
    ]
  };
  const printed = printer(t, 'print');
  printed.release();
  await reportPdf(report, {...files, 'answer.json': JSON.stringify(answer)});
  const chart = printed.html().match(/<figure class="comparison">([\s\S]*?)<\/figure>/)?.[1];
  assert.ok(chart);
  assert.ok(chart.includes('西&lt;&amp;&gt;') && chart.includes('1,250'));
  assert.ok(chart.includes('62.5%') && chart.includes('0%'));
  assert.doesNotMatch(chart, /<img|西<&>/);
});

test('PDF の作成中に切断すると印刷を終了し、別の報告の出力を受け付けます', async t => {
  const {runtime, id} = await reports(t);
  const other = await runtime.wait(
    runtime.start({mission: '手短な案内文を作成してください。', budget: 500000, iterations: 1, fault: false})
  );
  assert.equal(other.status, 'completed');
  const printerMock = printer(t, 'print');
  const server = createDashboard(runtime);
  const base = (await listen(server, t)) + '/api/runs/';
  const disconnected = Promise.withResolvers<void>();
  server.once('request', (_req, res) => res.once('close', () => disconnected.resolve()));
  const controller = new AbortController();
  const request = fetch(base + id + '/report?format=pdf', {signal: controller.signal});
  await printerMock.entered;
  const next = base + other.id + '/report';
  assert.equal((await fetch(next + '?format=pdf')).status, 409);
  const markdown = await fetch(next);
  assert.equal(markdown.status, 200);
  assert.ok((await markdown.text()).includes(other.id));
  controller.abort();
  await assert.rejects(request, {name: 'AbortError'});
  await disconnected.promise;
  const retry = await fetch(next + '?format=pdf');
  assert.equal(retry.status, 200);
  assert.equal(await retry.text(), '%PDF-test');
  assert.deepEqual(printerMock.counts(), {opened: 2, closed: 2, printed: 2});
});

// No wall-clock delay and no dependence on Chromium's error text.
for (const stage of ['page', 'print', 'close'] as const) {
  test('印刷の待機に期限を設け、遅れた処理を後続の出力に使いません (' + stage + ')', async t => {
    const {report, files, activity} = await reports(t);
    const fake = printer(t, stage);
    t.mock.timers.enable({apis: ['setTimeout']});
    const first = reportPdf(report, files, activity);
    await fake.entered;
    const timeout = assert.rejects(first, /PDF .*時間/);
    t.mock.timers.tick(stage === 'close' ? 35000 : 30000);
    await setImmediate();
    await timeout;
    assert.deepEqual(fake.counts(), {opened: 1, closed: 1, printed: stage === 'page' ? 0 : 1});
    assert.equal((await reportPdf(report, files, activity)).toString(), '%PDF-test');
    fake.release();
    await setImmediate();
    assert.deepEqual(fake.counts(), {opened: 2, closed: 2, printed: stage === 'page' ? 1 : 2});
  });
}

test('PDF の制限時間に達したら Markdown と再試行を案内し、印刷枠を戻します', async t => {
  const {runtime, id} = await reports(t);
  const fake = printer(t, 'page');
  const url = (await listen(createDashboard(runtime), t)) + '/api/runs/' + id + '/report?format=pdf';
  t.mock.timers.enable({apis: ['setTimeout']});
  const first = fetch(url);
  await fake.entered;
  t.mock.timers.tick(30000);
  const timeout = await first;
  assert.equal(timeout.status, 504);
  assert.equal(timeout.headers.get('content-disposition'), null);
  assert.match((await timeout.json()).error, /再度.*Markdown/);
  const retry = await fetch(url);
  assert.equal(retry.status, 200);
  assert.equal(await retry.text(), '%PDF-test');
  assert.deepEqual(fake.counts(), {opened: 2, closed: 2, printed: 1});
});

test('切断後は起動前に止まり、起動中ならブラウザーを閉じて印刷に進みません', async t => {
  const {report, files, activity} = await reports(t);
  const controller = new AbortController();
  const closed = t.mock.fn(async () => {});
  const launch = t.mock.method(chromium, 'launch', async () => {
    controller.abort();
    return {close: closed} as unknown as Browser;
  });
  const print = () => reportPdf(report, files, activity, controller.signal);
  await assert.rejects(print, {name: 'AbortError'});
  await assert.rejects(print, {name: 'AbortError'});
  assert.equal(launch.mock.callCount(), 1);
  assert.equal(closed.mock.callCount(), 1);
});
