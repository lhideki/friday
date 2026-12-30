import assert from 'node:assert/strict';
import test from 'node:test';
import {officerReserve} from '../../src/agents/officers.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';
import {observe} from '../../src/agents/observer.ts';
import {reviewResources, timeReview} from '../../src/runtime/resources.ts';
import {createRun} from '../../src/runtime/state.ts';
import {plan} from '../../src/planning/planner.ts';
import {Runtime} from '../../src/runtime/runtime.ts';

for (const strategy of ['single', 'hierarchical']) {
  test(strategy + ' の修正と統合の不足額を既存の見積もりから提示し、追加実行しません', async t => {
    const p = plan({strategy});
    const only = (id: string) => p.tasks.find(x => x.id === id)!.cost;
    const budget = p.estimate + only('T3') + only('T4') - 1;
    let count = 0;
    const runtime = new Runtime({
      dir: ':memory:',
      runner: async () => {
        count++;
        return [
          {name: '初回検査', ok: true, target: 'T2'},
          {name: '修正箇所', ok: false, target: 'T3'}
        ];
      }
    });
    t.after(() => runtime.close());
    const id = runtime.start({strategy, budget});
    const state = await runtime.wait(id);
    assert.equal(state.status, 'limit');
    assert.equal(state.cost, p.estimate);
    assert.equal(state.reserved, 0);
    assert.equal(state.plan.config.budget, budget);
    assert.equal(count, 1);
    assert.equal(state.observation?.stop, 'budget');
    const request = state.observation.resources;
    assert.ok(request);
    assert.equal(request.extraBudget, 1);
    assert.equal(request.budget, budget);
    assert.equal(request.extraSeconds, 0);
    assert.equal(request.work, only('T3') + only('T4'));
    assert.equal(request.jobs, 3);
    assert.equal(request.reason, 'repair');
    const snapshot = runtime.read(id);
    assert.deepEqual(snapshot.events.find(e => e.advice)?.advice?.resources, request);
    assert.equal(snapshot.events.filter(e => e.type === 'start' && e.task === 'T3').length, 1);
    assert.match(snapshot.events.at(-1)!.text, /Owner/);
    assert.match(snapshot.events.at(-1)!.text, /\$0\.000001/);
    assert.match(snapshot.events.at(-1)!.text, /自動/);
    assert.throws(() => runtime.control(id, 'resume'));
    assert.equal(runtime.read(id).state.cost, p.estimate);
    assert.equal(count, 1);
  });
}
function boundary() {
  const state = createRun(plan({strategy: 'single', seconds: 5}), 'sample', 1);
  state.plan.config.planning = {
    count: 0,
    spent: 0,
    usage: [],
    assessment: {
      reason: '配分のテスト',
      strategy: 'single',
      repairPercent: 100,
      time: {difficulty: 'routine', minutes: 10, seconds: 1800, reason: '根拠文を転記しません'}
    }
  };
  state.ms = 5012;
  state.done = ['T1'];
  state.results.T1 = 'sample-1';
  const first = state.plan.tasks[0];
  state.cost = first.cost;
  state.spending[first.instance] = first.cost;
  return state;
}
test('時間だけ・時間と費用の両方を区別し、見積もりと保存済みの進捗だけで提案します', t => {
  const runtime = new Runtime({dir: ':memory:'});
  t.after(() => runtime.close());
  for (const short of [0, 19]) {
    const s = boundary();
    s.questionUsage = {count: 1, spent: 40, held: 0, pending: 0};
    s.plan.config.budget = s.plan.estimate + 40 - short;
    const original = structuredClone(s);
    const review = timeReview(runtime, s);
    assert.ok(review);
    const advice = observe(s, {phase: 'execution', stop: 'time', work: review.work, buffer: review.audit.buffer});
    const proposal = reviewResources(s, advice, review.audit);
    assert.ok(proposal);
    assert.equal(proposal.extraBudget, short);
    assert.equal(proposal.extraSeconds, 1795);
    assert.equal(proposal.spent, s.cost + 40);
    assert.equal(proposal.reason, 'time');
    assert.equal(proposal.completed, 1);
    assert.ok(!proposal.text.includes('根拠文'));
    assert.equal(proposal.text.includes('予算は'), !!short);
    assert.equal(reviewResources(s, {...advice, rev: 2}, review.audit), undefined);
    assert.equal(reviewResources(s, {...advice, stop: 'operations'}, review.audit), undefined);
    assert.equal(reviewResources(s, {...advice, repeated: 1}, review.audit), undefined);
    assert.equal(reviewResources(s, advice, {...review.audit, peak: review.audit.peak + 1}), undefined);
    assert.equal(reviewResources(s, advice, {...review.audit, decision: 'invalid'}), undefined);
    assert.equal(
      reviewResources({...s, observation: {...advice, resources: proposal}}, advice, review.audit),
      undefined
    );
    assert.deepEqual(s, original);
  }
});
test('進捗・根拠不足、未精算、状態変更や既存上限で実現できない場合は追加を求めません', t => {
  const runtime = new Runtime({dir: ':memory:'});
  t.after(() => runtime.close());
  const s = boundary();
  for (const changes of [
    {reserved: 1},
    {running: ['T2']},
    {inflight: ['T2']},
    {localOperations: {}},
    {done: []},
    {results: {}},
    {rev: 2},
    {questionUsage: {count: 1, spent: 5, held: 5, pending: 0}},
    {questionUsage: {count: 1, spent: 5, held: 0, pending: 1}}
  ]) {
    assert.equal(timeReview(runtime, {...s, ...changes}), undefined);
  }
  const estimate = s.plan.config.planning!.assessment!;
  estimate.time!.seconds = 86401;
  const review = timeReview(runtime, s);
  assert.ok(review);
  const advice = observe(s, {phase: 'execution', stop: 'time', work: review.work});
  assert.equal(reviewResources(s, advice, review.audit), undefined);
  estimate.strategy = 'hierarchical';
  assert.equal(timeReview(runtime, s), undefined);
  delete s.plan.config.planning;
  assert.equal(timeReview(runtime, s), undefined);
});
test('時間到達時の観測と終了報告に同じ案を残し、上限と履歴を維持します', t => {
  const runtime = new Runtime({dir: ':memory:'});
  t.after(() => runtime.close());
  const s = boundary();
  const initial = structuredClone(s.plan.config);
  runtime.record(s, 'plan', '確認用の進捗です。', {definition: s.plan});
  runtime.limit(s, '時間上限');
  const {events, state} = runtime.read(s.id);
  assert.equal(state.status, 'limit');
  assert.deepEqual(state.plan.config, JSON.parse(JSON.stringify(initial)));
  const proposal = state.observation?.resources;
  assert.ok(proposal);
  assert.equal(proposal.reason, 'time');
  assert.equal(events.at(-1)?.type, 'limit');
  assert.equal(events.at(-2)?.type, 'observation');
  assert.equal(events.at(-2)?.advice?.resources?.text, proposal.text);
  assert.ok(events.at(-1)?.text.includes(proposal.text));
  assert.equal(
    events.some(e => e.type === 'model_call'),
    false
  );
});

for (const [budget, phase] of [
  [160000, 'dispatch'],
  [300000, 'verification']
] as const) {
  test(phase + ' で追加査読を依頼しなくても、未実行の報告費を一度だけ含めます', async t => {
    const {provider, chats} = await fakeProvider();
    const complete = provider.complete.bind(provider);
    provider.complete = async req => {
      const result = await complete(req);
      return {...result, input: req.upperInput ?? result.input, output: req.limit ?? result.output};
    };
    const runtime = new Runtime({
      dir: ':memory:',
      provider,
      runner: async () => [
        {name: '初回検査', ok: true, target: 'T2'},
        {name: '修正箇所', ok: false, target: 'T3'}
      ]
    });
    t.after(() => runtime.close());
    const id = runtime.start({
      mission: '一般的なタスク管理ツールを作成してください。追加の査読は不要です。',
      budget,
      iterations: 3,
      strategy: 'single',
      languageRoles: true
    });
    const state = await runtime.wait(id);
    const advice = state.observation;
    assert.equal(state.status, 'limit');
    assert.equal(state.reserved, 0);
    assert.ok(!state.plan.config.finalReview);
    assert.equal(advice?.phase, phase);
    assert.equal(advice?.stop, 'budget');
    const pending = officerReserve(state);
    assert.ok(pending > 0);
    assert.ok(advice.resources);
    const request = advice.resources;
    assert.equal(request.oversight, pending);
    assert.equal(request.extraBudget, request.work + pending + state.cost - budget);
    assert.equal(request.extraBudget, advice.shortfall);
    assert.equal(request.spent, state.cost);
    assert.ok(!chats.some(c => c.task === 'REPORTER'));
    const {events} = runtime.read(id);
    assert.ok(events.every(e => e.total + e.reserved <= budget));
    assert.equal(events.at(-1)?.type, 'limit');
    assert.equal(state.plan.config.budget, budget);
  });
}
