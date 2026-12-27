import assert from 'node:assert/strict';
import type {TestContext} from 'node:test';
import test from 'node:test';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {assessPlan} from '../../src/planning/estimation.ts';
import {sample} from '../../src/planning/scope.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {initialEstimate} from '../../src/shared/metrics.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';
import {useLocalData} from '../fixtures/local-data.ts';

useLocalData();

async function setup(t: TestContext) {
  const calls = await fakeProvider();
  const r = new Runtime({dir: ':memory:', provider: calls.provider});
  t.after(() => {
    assert.deepEqual([calls.chats, calls.decisions, calls.searches], [[], [], []]);
    assert.deepEqual(r.list(), []);
    r.close();
  });
  return r;
}

test('推定時は一つの実績スナップショットを全構造に適用し、承認やモデル呼び出しを行いません', async t => {
  const r = await setup(t);
  const one = r.preview({mission: sample});
  const design = one.tasks.find(t => t.id === 'T1');
  let reads = 0;
  r.observations.history = () => {
    reads++;
    assert.ok(design);
    return [
      {
        agent: design.agent,
        cap: design.cap,
        model: expectValue(design.model),
        input: 140,
        output: 40,
        count: 5,
        metered: 5,
        passed: 5
      }
    ];
  };
  const p = await r.estimate({mission: sample});
  assert.equal(reads, 1);
  assert.ok(p.comparison);
  assert.equal(p.comparison.measured, 1);
  const {rows} = p.comparison;
  assert.deepEqual(new Set(rows.map(x => x.strategy)), new Set(Object.keys(taxonomy.structures)));
  assert.equal(rows[0].strategy, p.resolved);
  assert.equal(rows[0].parallel, 2);
  assert.equal(rows[0].batches, 4);
  assert.equal(expectValue(rows.find(row => row.strategy === 'single')).parallel, 1);
  assert.ok(expectValue(rows.find(row => row.strategy === 'single')?.batches) > rows[0].batches);
  for (const row of rows) {
    const direct = r.preview({mission: sample, strategy: row.strategy});
    assert.ok(direct.budgetEstimate);
    assert.equal(row.initial, direct.budgetEstimate.initial);
    assert.equal(row.expected, initialEstimate(direct));
    assert.equal(row.retry, direct.budgetEstimate.retry);
    assert.equal(row.recommended, direct.budgetEstimate.recommended);
    assert.equal(row.status === 'ready', row.recommended <= p.config.budget);
  }
  const {comparison, ...approved} = p;
  assert.deepEqual(approved, r.preview({mission: sample}));
});

test('推定時の予算監査は次の並列作業の予約、後続の推計、修正の余裕を区別し、手動上限を変更しません', async t => {
  const r = await setup(t);
  const {
    rows: [ref]
  } = expectValue((await r.estimate()).comparison);
  assert.ok(ref.expected != null && ref.peak != null && ref.initial != null && ref.recommended != null);
  assert.ok(ref.expected < ref.peak && ref.peak < ref.initial && ref.initial < ref.recommended);
  for (const [budget, status] of [
    [0, 'blocked'],
    [ref.peak - 1, 'adjust'],
    [ref.peak, 'reserve'],
    [ref.initial, 'watch'],
    [ref.recommended, 'ready']
  ] as const) {
    const p = await r.estimate({budget});
    assert.equal(p.config.budget, budget);
    assert.equal(p.config.budgetMode, 'manual');
    assert.ok(p.comparison);
    assert.equal(p.comparison.rows[0].status, status);
    assert.equal(p.comparison.rows[0].recommended, ref.recommended);
  }
  const p = await r.estimate({strategy: 'market', iterations: 1, budget: 100000});
  assert.equal(p.resolved, 'market');
  assert.ok(p.comparison);
  assert.equal(p.comparison.rows[0].strategy, 'market');
  assert.equal(p.suggestedStrategy, 'hierarchical');
  assert.ok(p.comparison.rows.every(row => row.retry === 0));
});

test('推定は調査数、添付、利用者評価、ローカル計算を考慮し、単一構成の兼務を二重計上しません', async t => {
  const r = await setup(t);
  const search = await r.estimate({mission: 'Researcher 3名で Web 検索して最新の公式仕様を調査'});
  assert.ok(search.comparison);
  const {rows} = search.comparison;
  assert.equal(rows[0].searches, 3);
  assert.equal(rows[0].parallel, 3);
  const single = rows.find(row => row.strategy === 'single');
  assert.equal(expectValue(single).searches, 1);
  assert.equal(expectValue(single).agents, 1);
  assert.ok(expectValue(rows[0].initial) > expectValue(single?.initial));
  const attachments = [{name: '仕様.md', data: Buffer.from('仕様の詳細を追加します。').toString('base64')}];
  const mission = 'スマホの使いやすさを利用者視点で評価できるタスク管理アプリを作成してください。';
  const p = await r.estimate({mission, attachments});
  const b = p.budgetEstimate;
  assert.ok(b?.userReview);
  assert.ok(b.userReview.count > 0);
  assert.ok(b.initial > expectValue((await r.estimate({mission})).budgetEstimate).initial);
  assert.ok(p.comparison);
  assert.equal(p.comparison.rows[0].initial, Object.values(b.amounts).reduce((a, b) => a + b) + b.userReview.amount);
  assert.ok(!JSON.stringify(p.comparison).includes('仕様の詳細'));
  const local = await r.estimate({mission: '検証標本のデータセットで最高性能を目指してください。', budget: 0});
  assert.ok(local.local);
  assert.ok(local.comparison);
  assert.ok(local.comparison.rows.every(r => r.expected === 0 && r.status === 'ready' && r.peak === 0));
});

test('推定の中止後は比較を続けず、予算明細の不整合や依存関係の循環を見逃しません', async t => {
  const r = await setup(t);
  let count = 0;
  assert.equal(await r.estimate({}, () => ++count === 3), undefined);
  assert.equal(count, 3);
  const p = r.preview();
  p.tasks[0].cost++;
  assert.throws(() => assessPlan(p, []), /見積もりと合計額/);
  const cyclic = r.preview();
  cyclic.tasks[0].deps = [expectValue(cyclic.tasks.at(-1)).id];
  assert.throws(() => assessPlan(cyclic, []), /依存関係/);
});
