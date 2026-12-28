import assert from 'node:assert/strict';
import test from 'node:test';
import {chromium, type Browser} from 'playwright';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {openAIModels} from '../../src/models/catalog.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {counter} from '../fixtures/artifact-fixture.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

// Only synthetic responses. A new runtime, history and browser storage for each trial.
const mission = '来場者数のカウンターアプリを作成してください。再読み込み時も件数を保持します。追加査読は不要です。';
const budget = 5000000;
const worker = ['none', 'low', 'medium', 'high'];
const policies = ['fleet', 'astra', 'three', 'without-astra'];
const cases = ['valid', 'superficial', 'repair', 'exhausted'];
const three = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.3-astra'];
const document = JSON.stringify({
  title: '確認結果',
  summary: '操作後の状態を示します。',
  sections: [{kind: 'asset', heading: '操作画面', asset: 'capture', sources: ['capture']}]
});

async function trial(browser: Browser, arm: string, scenario: string) {
  const {provider, chats, decisions} = await fakeProvider(undefined, {
    ...counter,
    REPORTER: {note: '操作を確認しました。', document}
  });
  const models = arm === 'three' ? three : arm === 'without-astra' ? [...three.slice(0, 2), 'gpt-6.2-sol'] : undefined;
  provider.catalog.models = openAIModels.filter(m => !models || models.includes(m.id));
  const complete = provider.complete;
  let drafts = 0;
  provider.complete = async request => {
    const result = await complete(request);
    if (request.task !== 'T2') return result;
    ++drafts;
    const content =
      scenario === 'superficial'
        ? counter.T2.content.replace('localStorage.n||0', '0')
        : scenario === 'exhausted' || (scenario === 'repair' && drafts < 3)
          ? counter.T2.content.replace('++n', 'n')
          : counter.T2.content;
    return {...result, text: JSON.stringify({content})};
  };
  const page = await browser.newPage({viewport: {width: 390, height: 700}});
  const captures: Uint8Array[] = [];
  let html = '';
  await page.route('**/*', route => route.fulfill({contentType: 'text/html', body: html}));
  const runtime = new Runtime({
    dir: ':memory:',
    provider,
    runner: async (files, _features, _signal, capture) => {
      html = files['artifact.txt'];
      await page.goto('http://127.0.0.1/');
      await page.evaluate(() => localStorage.clear());
      await page.reload();
      await page.click('#count');
      const screen = await page.screenshot();
      captures.push(screen);
      capture?.(screen);
      return [{name: '最初の操作で件数が増えます', target: 'T2', ok: (await page.textContent('#total')) === '1'}];
    }
  });
  const rule = taxonomy.routing['cap.author'];
  const original = rule.effort;
  try {
    const fixed = worker.includes(arm);
    if (fixed) rule.effort = arm;
    const model = fixed ? 'gpt-6.2-sol' : arm === 'astra' ? 'gpt-6.3-astra' : '';
    const start = performance.now();
    const state = await runtime.wait(
      runtime.start({mission, budget, model, iterations: 3, languageRoles: true, allowJoins: false})
    );
    const ms = Math.round(performance.now() - start);
    const completed = state.status === 'completed';
    assert.equal(state.status, scenario === 'exhausted' ? 'limit' : 'completed');
    assert.equal(state.reserved, 0);
    assert.ok(state.cost <= budget);
    const {events} = runtime.read(state.id);
    assert.equal(
      state.cost,
      events.filter(e => e.type === 'usage').reduce((n, e) => n + (e.cost ?? 0), 0)
    );
    const reporter = chats.find(c => c.task === 'REPORTER');
    assert.ok(state.plan.officers?.find(o => o.role === 'Reporter')?.document);
    assert.equal(!!reporter, completed);
    if (reporter) {
      assert.ok(reporter.schema.properties.document);
      assert.ok(reporter.prompt.includes('"id":"capture"'));
      assert.ok(state.officerNotes?.Reporter?.document);
    }
    // Check persistence independently after the internal verdict, without giving this result to the fleet.
    await page.reload();
    const kept = (await page.textContent('#total')) === '1';
    await page.click('#count');
    const incremented = (await page.textContent('#total')) === '2';
    const passed = completed && kept && incremented;
    assert.equal(passed, scenario === 'valid' || scenario === 'repair');
    const calls = chats.map(c => [c.task, c.model, c.effort, c.limit]);
    if (model) assert.ok(chats.every(c => c.model === model));
    assert.ok(chats.every(c => (models ?? taxonomy.system2Models).includes(c.model)));
    const efforts = chats.filter(c => c.task === 'T2').map(c => c.effort);
    if (fixed) {
      const path = arm === 'none' || arm === 'low' ? ['low', 'medium', 'medium'] : [arm, arm, arm];
      assert.deepEqual(efforts, path.slice(0, scenario === 'repair' || scenario === 'exhausted' ? 3 : 1));
    }
    return {
      row: {
        arm,
        scenario,
        budget,
        status: state.status,
        completed,
        kept,
        incremented,
        passed,
        ms,
        cost: state.cost,
        held: state.reserved,
        iterations: state.iteration,
        authored: !!state.officerNotes?.Reporter?.document,
        calls
      },
      controls: {
        captures,
        decisions,
        calls: chats.map(c => [c.task, c.model, c.task === 'T2' ? null : c.effort, c.limit, c.prompt, c.schema])
      }
    };
  } finally {
    rule.effort = original;
    runtime.close();
    await page.close();
  }
}

test('開始 effort 以外の条件を固定し、実行中の合格と成果物の独立評価を区別します', async t => {
  const n = Number(process.env.FR_QUALITY_TRIALS ?? 0);
  assert.ok(Number.isInteger(n) && n >= 0 && n <= 100);
  const browser = await chromium.launch({chromiumSandbox: true});
  t.after(() => browser.close());
  const rows: Awaited<ReturnType<typeof trial>>['row'][] = [];
  for (let i = 0; i < Math.max(1, n); i++) {
    for (const scenario of n ? cases : ['repair', 'superficial']) {
      let reference: unknown;
      const arms = n ? [...worker, ...policies] : scenario === 'repair' ? worker : ['none'];
      for (const arm of [...arms.slice(i % arms.length), ...arms.slice(0, i % arms.length)]) {
        const {row, controls} = await trial(browser, arm, scenario);
        if (worker.includes(arm)) {
          reference ??= controls;
          assert.deepEqual(controls, reference);
        }
        if (n) {
          rows.push(row);
          console.log('FR_QUALITY ' + JSON.stringify({trial: i + 1, ...row}));
        }
      }
    }
  }
  if (!n) return;
  for (const arm of [...worker, ...policies]) {
    const group = rows.filter(row => row.arm === arm);
    const total = group.length;
    const completed = group.filter(r => r.completed).length;
    const passed = group.filter(r => r.passed).length;
    const cost = group.reduce((sum, r) => sum + r.cost, 0);
    const times = group.map(r => r.ms).sort((a, b) => a - b);
    const percentile = (p: number) => times[Math.ceil(p * total) - 1];
    const summary = {
      arm,
      total,
      completed,
      passed,
      falsePass: completed - passed,
      cost,
      costPerPass: passed ? cost / passed : null,
      p50: percentile(0.5),
      p95: percentile(0.95)
    };
    console.log('FR_QUALITY_SUMMARY ' + JSON.stringify(summary));
  }
});
