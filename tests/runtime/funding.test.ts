import assert from 'node:assert/strict';
import {syntheticModels} from '../fixtures/synthetic-models.ts';
import type {TestContext} from 'node:test';
import test from 'node:test';
import {auditEstimate} from '../../src/agents/audit.ts';
import type {BudgetPolicy, MissionInput, Provider, Runner, WorkEstimate} from '../../src/contracts/index.ts';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {touchRating} from '../../src/tools/verification/experience.ts';
import {project} from '../../web/fleet/observatory.ts';
import {adjustment, counter} from '../fixtures/artifact-fixture.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const mission = 'タスク管理ツールを作成。追加の査読は不要です。';
const runner = async () => [{name: '保存', target: 'T3', ok: true}];
async function create(t: TestContext) {
  syntheticModels(t, 'fast', 'deep', 'low-quality');
  const models = [
    {id: 'fast', quality: 3, input: 1, output: 2, efforts: ['none']},
    {id: 'deep', quality: 3, input: 4, output: 8, efforts: ['low']},
    {id: 'low-quality', quality: 1, input: 0, output: 0, efforts: ['low'], skills: ['unrelated']}
  ];
  const provider: Provider = {catalog: {source: 'fixture', live: true, models}};
  const replies: Record<string, object> = counter;
  const calls: [string, string][] = [];
  provider.complete = async req => {
    assert.ok(req.task);
    calls.push([req.task, req.model]);
    return {text: JSON.stringify(replies[req.task]), input: 100, output: 30};
  };
  const r = new Runtime({dir: ':memory:', runner, provider});
  t.after(() => r.close());
  const run = async (options: MissionInput) => r.read((await r.wait(r.start({mission, ...options}))).id);
  return {r, calls, run};
}

test('Manager は個体別に見積もり、Observer は実績と残作業の合計を各委譲前に独立に監査します', async t => {
  const {r, run} = await create(t);
  const {state, events} = await run({});
  assert.equal(state.status, 'completed');
  assert.equal(expectValue(r.preview({mission}).budgetEstimate).role, 'Manager');
  const estimate = events.find(e => e.estimate);
  assert.ok(estimate?.estimate);
  assert.equal(estimate.role, 'Manager');
  assert.equal(estimate.agent, 'lead');
  assert.deepEqual(expectValue(estimate.estimate.allocations.find(a => a.instance === 'lead')).tasks, ['T1', 'T4']);
  assert.equal(estimate.estimate.allocations.length, 3);
  for (const audit of events.filter(e => e.type === 'observer_audit')) {
    const prior = events.find(e => e.event_id === audit.estimateId);
    assert.ok(prior?.estimate);
    assert.ok(prior.seq < audit.seq);
    assert.equal(audit.agent, 'observer');
    const b = audit.budgetAudit;
    assert.ok(b);
    assert.equal(b.role, 'Observer');
    assert.equal(b.ceiling, prior.estimate.ceiling);
    assert.equal(
      b.accounts.reduce((sum, a) => sum + a.spent, 0),
      audit.total
    );
    assert.equal(b.forecast, b.accounts.reduce((sum, a) => sum + a.spent + a.required, 0) + b.reserved);
    assert.ok(b.forecast <= b.budget);
  }
  const last = expectValue(project(state.plan, events).budgetAudit).budgetAudit;
  assert.ok(last);
  assert.equal(last.forecast, state.cost);
  assert.equal(state.spending.lead, 800);
  assert.equal(state.reserved, 0);
  assert.equal(auditEstimate(state, {...estimate.estimate, ceiling: 1}).decision, 'invalid');
  const before = {...state, plan: expectValue(events[0].definition), cost: 0, spending: {}, done: []};
  const ready = [before.plan.tasks[0]];
  assert.notEqual(auditEstimate(before, estimate.estimate, ready).decision, 'invalid');
  for (const edit of [
    q => q.allocations[0].expected++,
    q => q.allocations[0].tasks.pop(),
    q => q.allocations.pop(),
    q => (q.work[0].model = 'other'),
    q => (q.work[0].calls[0].api = 'decisions'),
    q => q.work[0].calls[0].ceiling++,
    q => (q.work[0].calls[0].effort = 'medium'),
    q => q.work[0].calls.pop(),
    q => (q.work[0].instance = 'other'),
    q => q.work.pop() // Removing a zero-cost test does not change either total.
  ] satisfies ((q: WorkEstimate) => void)[]) {
    const altered: WorkEstimate = structuredClone(estimate.estimate);
    edit(altered);
    assert.equal(auditEstimate(before, altered, ready).decision, 'invalid');
  }
  assert.equal(auditEstimate({...before, spending: {lead: 1}}, estimate.estimate, ready).decision, 'invalid');
  const committed = auditEstimate({...state, cost: 1, reserved: 50}, estimate.estimate);
  assert.equal(committed.forecast, 51 + estimate.estimate.ceiling);
  assert.equal(committed.remaining, state.plan.config.budget - 51);
});

test('予算超過を予測すると必要品質を保って再配分し、指定モデルを無断で変えません', async t => {
  const {calls, run} = await create(t);
  const {state, events} = await run({budget: 55000});
  assert.equal(state.status, 'completed');
  const change = events.find(e => e.type === 'model_change');
  const correction = events.find(e => e.intervention?.action === 'reassign');
  assert.ok(change);
  assert.equal(change.cause, 'budget');
  assert.equal(change.previous, 'deep');
  assert.equal(change.model, 'fast');
  assert.ok(correction?.intervention?.after);
  assert.ok(correction.intervention.before.forecast > 55000);
  assert.ok(correction.intervention.after.forecast <= 55000);
  assert.equal(
    correction.intervention.saving,
    correction.intervention.before.peak - correction.intervention.after.peak
  );
  // The two independent producers can be dispatched in either order.
  assert.equal(calls[0][0], 'T1');
  assert.equal(calls.at(-1)?.[0], 'T4');
  assert.deepEqual(
    calls.toSorted(([a], [b]) => a.localeCompare(b)),
    [
      ['T1', 'fast'],
      ['T2', 'fast'],
      ['T3', 'fast'],
      ['T4', 'fast']
    ]
  );
  assert.equal(expectValue(project(state.plan, events.slice(0, change.seq - 1)).nodes.lead.task).model, 'deep');
  assert.equal(expectValue(project(state.plan, events.slice(0, change.seq)).nodes.lead.task).model, 'fast');
  const pinned = await run({budget: 100000, model: 'deep'});
  assert.equal(pinned.state.status, 'limit');
  assert.equal(pinned.state.cost, 0);
  assert.equal(calls.length, 4);
  assert.ok(!pinned.events.some(e => e.type === 'model_change'));
});

test('修正時に査読も再見積もりし、統合と全試験を予約できたときだけ必要な担当を再配分します', async t => {
  // The reviewer's bounded evidence makes the input-heavy model expensive
  // to reserve, despite its lower estimate for typical short requests.
  syntheticModels(t, 'worker', 'wide', 'lean');
  const models = [
    {id: 'worker', quality: 3, input: 1, output: 2, skills: ['writing', 'coding', 'extraction']},
    {id: 'wide', quality: 3, input: 5, output: 1, skills: ['reasoning']},
    {id: 'lean', quality: 3, input: 0.5, output: 45, skills: ['reasoning']}
  ];
  const provider: Provider = {catalog: {source: 'fixture', live: true, models}};
  const replies: Record<string, object> = counter;
  provider.complete = async req => ({
    text: JSON.stringify(req.adjustments ? adjustment : (replies[expectValue(req.task)] ?? {note: '査読しました。'})),
    input: expectValue(req.upperInput),
    output: expectValue(req.limit)
  });
  for (const [budget, changes] of [
    [830000, 1],
    [805000, 2],
    [780000, 0]
  ] as const) {
    let rounds = 0;
    const runtime = new Runtime({
      provider,
      dir: ':memory:',
      runner: async () => [{name: '保存', target: 'T3', ok: ++rounds >= 3}],
      inspectUser: async () => Array.from({length: 12}, () => ({name: '確認', ok: true}))
    });
    t.after(() => runtime.close());
    const s = await runtime.wait(
      runtime.start({
        mission: '一般的なタスク管理ツールを作成してください。技術査読と利用者視点での査読をお願いします。',
        strategy: 'hierarchical',
        budget
      })
    );
    const {events} = runtime.read(s.id);
    const offers = events.flatMap(e =>
      e.intervention?.action === 'reassign' && e.intervention.phase === 'repair' ? [e.intervention] : []
    );
    assert.equal(offers.length, changes);
    assert.equal(s.status, changes ? 'completed' : 'limit');
    assert.equal(rounds, changes ? 3 : 2);
    assert.equal(s.reserved, 0);
    assert.ok(events.every(e => e.total + e.reserved <= budget && e.reserved >= 0));
    const reviews = s.plan.tasks.filter(t => ['Q1', 'U1'].includes(t.id));
    assert.equal(reviews.length, 2);
    assert.equal(reviews.filter(t => t.model === 'lean').length, changes);
    for (const task of reviews) {
      assert.equal(s.avoid[task.id], undefined);
      assert.equal(events.filter(e => e.type === 'finish' && e.task === task.id).length, rounds);
    }
    if (changes) {
      const last = expectValue(offers.at(-1)?.after);
      assert.ok(offers[0].before.shortfall > 0);
      assert.ok(last.expected > offers[0].before.expected);
      assert.equal(last.decision, 'approve');
      assert.equal(last.forecast, s.cost);
      assert.ok(offers.every(item => item.saving === item.before.ceiling - expectValue(item.after).ceiling));
    } else {
      assert.equal(s.observation?.stop, 'budget');
      assert.ok(!events.some(e => e.type === 'model_change' && e.cause === 'budget'));
    }
  }
});

test('合格後の改善も再配分で予算に収め、費用が足りなければ元の割当と成果を維持します', async t => {
  syntheticModels(t, 'wide', 'lean');
  const models = [
    {id: 'wide', quality: 3, input: 4, output: 8, efforts: ['none']},
    {id: 'lean', quality: 3, input: 1, output: 2, efforts: ['low']}
  ];
  const provider: Provider = {catalog: {source: 'fixture', live: true, models}};
  const replies: Record<string, object> = counter;
  // Consume each reservation in full so the remaining budget is predictable.
  provider.complete = async req => ({
    text: JSON.stringify(req.adjustments ? adjustment : replies[expectValue(req.task)]),
    input: expectValue(req.upperInput),
    output: expectValue(req.limit)
  });
  for (const [extra, model, improved] of [
    [85000, '', true],
    [500, '', false],
    [85000, 'wide', false]
  ] as const) {
    const r = new Runtime({
      provider,
      dir: ':memory:',
      runner: async files => [
        {
          name: '操作',
          target: 'T2',
          ok: true,
          fuzzy: touchRating({threshold: 75, trials: 1}, [
            {width: 320, minSide: files['artifact.txt'].includes('min-height:48px') ? 48 : 33, fits: true}
          ])
        }
      ]
    });
    t.after(() => r.close());
    const options = {strategy: 'single', model};
    const initial = expectValue(r.preview(options).budgetEstimate).initial;
    const budget = initial + extra;
    const s = await r.wait(r.start({...options, budget}));
    const {events} = r.read(s.id);
    assert.equal(s.status, 'completed');
    assert.equal(s.reserved, 0);
    assert.ok(events.every(e => e.total + e.reserved <= budget));
    assert.equal(s.iteration, improved ? 2 : 1);
    const changes = events.filter(e => e.intervention?.phase === 'enhancement').map(e => e.intervention);
    if (improved) {
      assert.ok(
        changes.length > 0 && changes.every(c => expectValue(c).previous === 'wide' && expectValue(c).model === 'lean')
      );
      assert.ok(changes[0]);
      assert.ok(changes[0].before.shortfall > 0);
      assert.equal(expectValue(changes.at(-1)?.after).decision, 'approve');
      assert.equal(s.cost, expectValue(changes.at(-1)?.after).forecast);
      assert.ok(s.qualityHistory);
      assert.ok(s.qualityHistory[0].accepted);
    } else {
      assert.equal(changes.length, 0);
      assert.equal(s.cost, initial);
      assert.equal(expectValue(s.plan.tasks.find(t => t.id === 'T2')).model, 'wide');
      assert.ok(s.qualityStop != null);
      assert.match(s.qualityStop, /残予算/);
    }
  }
});

test('並列予約の超過を検知した場合は順次実行に切り替え、残作業も払えない場合は呼出前に止めます', async t => {
  const {calls, run} = await create(t);
  const {state, events} = await run({budget: 44000, model: 'fast'});
  const intervention = events.find(e => e.intervention?.action === 'defer');
  assert.equal(state.status, 'completed');
  assert.ok(intervention?.intervention?.after);
  assert.deepEqual(intervention.intervention.deferred, ['T2']);
  assert.ok(intervention.intervention.before.forecast > 44000);
  assert.ok(intervention.intervention.after.forecast <= 44000);
  const start = (id: string) => events.find(e => e.type === 'start' && e.task === id);
  assert.ok(expectValue(events.find(e => e.type === 'finish' && e.task === 'T3')).seq < expectValue(start('T2')).seq);
  assert.notEqual(expectValue(start('T2')).batch, expectValue(start('T3')).batch);
  assert.ok(events.every(e => e.reserved >= 0 && e.total + e.reserved <= 44000));
  assert.equal(Math.max(...events.filter(e => e.active).map(e => expectValue(e.active).Worker?.length ?? 0)), 1);
  assert.equal(state.cost, 640);
  const blocked = await run({budget: 27000, model: 'fast'});
  assert.equal(blocked.state.status, 'limit');
  assert.equal(blocked.state.cost, 0);
  assert.equal(blocked.state.reserved, 0);
  assert.equal(calls.length, 4);
  assert.ok(expectValue(blocked.events.find(e => e.estimate)?.estimate).work[0].ceiling < 27000);
  const stop = blocked.events.find(e => e.intervention?.action === 'stop');
  assert.ok(stop?.intervention);
  assert.ok(stop.intervention.before.shortfall > 0);
  assert.ok(blocked.state.observation);
  assert.equal(blocked.state.observation.stop, 'budget');
});

test('Observer は余裕があれば異なる観点の査読を追加し、同じ評価や検索を無用に繰り返しません', async t => {
  const r = new Runtime({
    dir: ':memory:',
    runner,
    inspectUser: async () => Array.from({length: 5}, () => ({name: '確認', ok: true}))
  });
  t.after(() => r.close());
  const s = await r.wait(r.start({budget: 100000, fault: false}));
  const {events} = r.read(s.id);
  assert.equal(s.status, 'completed');
  assert.equal(s.iteration, 1);
  const added = events.filter(e => e.type === 'role_joined');
  assert.deepEqual(
    added.map(e => expectValue(e.review).request.role),
    ['Advisor', 'Reviewer', 'UserReviewer']
  );
  assert.ok(added[0].seq < expectValue(events.find(e => e.type === 'start' && e.task === 'T2')).seq);
  assert.ok(added[2].review);
  assert.equal(added[2].review.granted, 3);
  assert.ok(s.briefing && s.observation);
  assert.ok(s.briefing.extended);
  assert.ok(
    added.every(e => expectValue(e.review).request.proactive && expectValue(e.review?.request.from)[0] === 'observer')
  );
  assert.ok(added.every(e => expectValue(e.review?.audit).forecast <= s.plan.config.budget));
  assert.equal(s.searchUsed, 0);
  assert.ok(s.cost < s.plan.config.budget);
  assert.equal(s.observation.decision, 'complete');
});

test('最優先の変更を予約できない場合も、再検査まで収まる保留中の査読を実行します', async t => {
  const r = new Runtime({
    dir: ':memory:',
    inspectUser,
    runner: async () => [
      {
        name: '操作',
        target: 'T2',
        ok: true,
        fuzzy: touchRating({threshold: 75, trials: 1}, [{width: 320, minSide: 34, fits: true}])
      }
    ]
  });
  t.after(() => r.close());
  for (const [budget, role] of [
    [7000, null],
    [8000, 'Reviewer'],
    [10100, 'UserReviewer']
  ] as const) {
    const s = await r.wait(r.start({budget, fault: false}));
    const {events} = r.read(s.id);
    const changes = events.filter(e => e.intervention?.action === 'alternative');
    assert.equal(s.status, 'completed');
    assert.equal(s.reserved, 0);
    assert.ok(events.every(e => e.total + e.reserved <= expectValue(budget)));
    assert.equal(s.searchUsed, 0);
    assert.equal(changes.length, Number(!!role));
    assert.equal(s.qualityHistory?.length ?? 0, Number(!!role));
    assert.equal(s.plan.improvements, undefined);
    if (role) {
      assert.ok(changes[0].intervention);
      const {before, after} = changes[0].intervention;
      assert.ok(before.shortfall > 0 && before.forecast > expectValue(budget));
      assert.equal(expectValue(after).decision, 'approve');
      assert.ok(budget != null);
      assert.ok(expectValue(after).forecast <= budget);
      assert.ok(s.qualityHistory);
      assert.equal(s.qualityHistory[0].proposal.role, role);
      assert.ok(s.qualityHistory[0].accepted);
      assert.equal(s.cost, expectValue(after).forecast);
      assert.equal(events.filter(e => e.type === 'role_joined' && expectValue(e.review).request.afterPass).length, 1);
    }
    assert.ok(s.qualityStop != null);
    assert.match(s.qualityStop, /残予算/);
  }
});

const inspectUser = async () => Array.from({length: 5}, (_, i) => ({name: '操作 ' + i, ok: true}));
async function policyRun(
  patch: Partial<BudgetPolicy> = {},
  options: MissionInput = {},
  provider?: Provider,
  verify: Runner = runner
) {
  const observer = taxonomy.roles.Observer;
  const original = observer.budget;
  const r = new Runtime({dir: ':memory:', runner: verify, inspectUser, provider});
  try {
    observer.budget = {...original, ...patch};
    const id = r.start({budget: 100000, fault: false, ...options});
    // A later edit cannot change the live run's criteria.
    observer.budget = original;
    await r.wait(id);
    return r.read(id);
  } finally {
    observer.budget = original;
    r.close();
  }
}

test('agents.yaml から取り込んだ順序・修正余裕を保存し、利用者が断った査読を追加しません', async () => {
  const reviews = ['UserReviewer', 'Reviewer'];
  const {state, events} = await policyRun({reviews, extendedAtMultiple: 0, repairReservePercent: 60});
  const joins = events.filter(e => e.type === 'role_joined');
  assert.deepEqual(
    joins.map(e => expectValue(e.review).request.role),
    reviews
  );
  assert.ok(state.briefing);
  assert.deepEqual(state.briefing.budgetPolicy.reviews, reviews);
  for (const b of events.filter(e => e.profile))
    assert.equal(expectValue(b.profile).budgetPolicy.repairReservePercent, 60);
  const base = await policyRun({reviews, extendedAtMultiple: 0});
  const full = expectValue(base.events.find(e => e.type === 'role_joined')?.review).repair;
  assert.ok(joins[0].review && full != null);
  assert.equal(joins[0].review.repair, Math.ceil(full * 0.6));
  const disabled = await policyRun({reviews: []});
  assert.ok(!disabled.events.some(e => e.type === 'role_joined'));
  const skipped = await policyRun({reviews}, {mission});
  assert.ok(!skipped.events.some(e => e.type === 'role_joined'));
});

test('初回の未達で助言を求めます。閾値を上げた場合と、予算不足の場合は増員しません', async () => {
  for (const [patch, budget, expected] of [
    [{}, 100000, true],
    [{adviseAfter: 2}, 100000, false],
    [{}, 8000, false]
  ] as const) {
    let attempts = 0;
    const {state, events} = await policyRun({extendedAtMultiple: 0, ...patch}, {budget}, undefined, async () => [
      {name: '再表示', target: 'T3', ok: ++attempts > 1}
    ]);
    assert.equal(state.status, 'completed');
    assert.equal(state.iteration, 2);
    assert.equal(
      events.some(e => e.type === 'role_joined' && expectValue(e.review).request.role === 'Advisor'),
      expected
    );
    assert.ok(events.every(e => e.total + e.reserved <= budget));
  }
});

test('先の査読を精算した余力で追加評価を再判定し、修正分と上限を守ります', async () => {
  // Find the boundary after Q1 settles using this model's current prompt
  // sizes. A one-unit shortfall should defer U1 until after verification.
  const probe = await policyRun({recheckAfterSettlement: true}, {budget: 300000}, (await fakeProvider()).provider);
  const threshold = expectValue(
    probe.events.find(e => e.review?.request.role === 'UserReviewer')?.review?.audit?.forecast
  );
  for (const [recheckAfterSettlement, budget, joined] of [
    [true, threshold, true],
    [true, threshold - 1, false],
    [false, threshold, false]
  ] as const) {
    const {provider, chats} = await fakeProvider();
    const {state, events} = await policyRun({recheckAfterSettlement}, {budget}, provider);
    assert.equal(state.status, 'completed');
    const deferred = events.filter(e => e.intervention?.action === 'recheck');
    assert.equal(deferred.length, Number(recheckAfterSettlement));
    const settled = events.find(e => e.type === 'finish' && e.task === 'Q1');
    const review = events.find(e => e.review?.request.role === 'UserReviewer');
    assert.ok(review?.review);
    assert.equal(review.review.approved, joined);
    if (recheckAfterSettlement) {
      assert.ok(deferred[0].seq < expectValue(settled).seq && expectValue(settled).seq < review.seq);
      assert.ok(deferred[0].intervention);
      assert.ok(deferred[0].intervention.before.forecast > budget);
      assert.ok(review?.review?.audit);
      assert.equal(deferred[0].intervention.before.buffer, review.review.repair);
      assert.equal(review.review.audit.forecast <= budget, joined);
    }
    const late = events.find(e => e.type === 'role_joined' && expectValue(e.review).request.afterPass);
    assert.equal(!!late, recheckAfterSettlement && !joined);
    if (late) {
      assert.ok(late.review?.audit);
      assert.equal(late.review.request.role, 'UserReviewer');
      assert.equal(late.review.audit.buffer, 0);
      assert.ok(late.review.audit.forecast <= budget);
      assert.ok(late.seq > expectValue(events.find(e => e.type === 'finish' && e.task === 'T5')).seq);
    }
    assert.equal(chats.filter(c => c.task === 'U1').length, Number(joined || !!late));
    assert.equal(chats.filter(c => c.task === 'Q1').length, 1);
    assert.ok(events.every(e => e.total + e.reserved <= budget && e.reserved >= 0));
    assert.equal(state.searchUsed, 0);
  }
});

test('修正後に予算が残る場合だけ初回に見送った利用者評価を追加し、再検査まで精算します', async () => {
  for (const [recheckAfterSettlement, budget, expected] of [
    [true, 225000, true],
    [false, 225000, false],
    [true, 150000, true]
  ] as const) {
    const {provider, chats} = await fakeProvider();
    let count = 0;
    const {state, events} = await policyRun({recheckAfterSettlement}, {budget}, provider, async () => [
      {name: '優先度を保持', target: 'T3', ok: ++count > 1}
    ]);
    assert.equal(state.status, 'completed');
    assert.equal(state.iteration, 2);
    const initial = events.find(
      e => e.type === 'join_declined' && expectValue(e.review).request.role === 'UserReviewer'
    );
    assert.ok(
      expectValue(initial?.review?.repair) > 0 &&
        expectValue(initial?.review?.required) > expectValue(initial?.review?.remaining)
    );
    const approved = events.find(
      e => e.type === 'role_joined' && expectValue(e.review).request.role === 'UserReviewer'
    );
    assert.equal(!!approved, expected);
    if (expected) {
      const fixed = events.find(e => e.iteration === 2 && e.type === 'finish' && e.task === 'T3');
      assert.ok(
        expectValue(initial).seq < expectValue(fixed).seq && expectValue(fixed).seq < expectValue(approved).seq
      );
      assert.ok(approved?.review?.audit);
      assert.equal(approved.review.request.afterRepair, true);
      assert.ok(approved.review.audit.forecast <= budget);
      assert.equal(state.userChecks.length, 5);
    }
    assert.equal(chats.filter(c => c.task === 'U1').length, Number(expected));
    assert.ok(events.every(e => e.total + e.reserved <= budget));
    assert.equal(state.reserved, 0);
  }
});

test('推奨額の倍数で検査範囲を切り替え、単一構成・参加禁止・上限を優先します', async t => {
  const r = new Runtime({dir: ':memory:', runner, inspectUser});
  t.after(() => r.close());
  const p = r.preview({});
  assert.ok(p.budgetEstimate);
  const threshold = p.budgetEstimate.recommended * taxonomy.roles.Observer.budget.extendedAtMultiple;
  assert.equal(expectValue(r.preview({budget: threshold - 1}).observer).extended, false);
  assert.equal(expectValue(r.preview({budget: threshold}).observer).extended, true);
  for (const options of [{strategy: 'single'}, {mission}]) {
    const s = await r.wait(r.start({...options, budget: 1000000, fault: false}));
    assert.ok(s.briefing);
    assert.ok(s.briefing.extended);
    assert.ok(!s.plan.tasks.some(t => t.join));
    assert.equal(s.searchUsed, 0);
    assert.equal(s.reserved, 0);
    assert.equal(s.status, 'completed');
  }
});

test('十分な予算では設計の助言、独立査読、利用者の異なる観点と追加検査を実施します', async t => {
  const {provider} = await fakeProvider();
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const s = await r.wait(r.start({budget: 3000000}));
  assert.equal(s.status, 'completed');
  assert.ok(s.report);
  assert.deepEqual(s.report.manager.joined, ['Advisor', 'Reviewer', 'UserReviewer']);
  assert.ok(s.reports.some(c => c.name.includes('幅320px') && c.ok));
  assert.ok(s.reports.some(c => c.name.includes('来場者数を保存') && c.ok));
  assert.equal(s.userChecks.length, 5);
  const {events} = r.read(s.id);
  assert.ok(
    events
      .filter(e => e.type === 'role_joined')
      .every(e => expectValue(e.review?.required) <= expectValue(e.review?.remaining))
  );
  assert.ok(events.every(e => e.total + e.reserved <= 1000000));
  assert.equal(
    s.cost,
    events.filter(e => e.type === 'usage').reduce((n, e) => n + expectValue(e.cost), 0)
  );
  assert.equal(s.searchUsed, 0);
});
