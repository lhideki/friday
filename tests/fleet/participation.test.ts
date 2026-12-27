import assert from 'node:assert/strict';
import type {TestContext} from 'node:test';
import test from 'node:test';
import {qualityRequest} from '../../src/agents/improvements.ts';
import type {MissionInput, RuntimeOptions} from '../../src/contracts/index.ts';
import {parseDecision} from '../../src/models/response.ts';
import {validate} from '../../src/planning/assignments.ts';
import {plan} from '../../src/planning/planner.ts';
import {markdown} from '../../src/reporting/report-export.ts';
import {askReport} from '../../src/reporting/report-questions.ts';
import {queueSupport, readyRequest, repairSupport, reviewJoin} from '../../src/runtime/participation.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {members, project} from '../../web/fleet/observatory.ts';
import {expectValue} from '../fixtures/assertions.ts';

const mission = 'Researcher 3名でWeb検索し、絞り込みと並べ替えを備えた在庫管理ツールを作成';
const checks = (ok: boolean) => ['絞り込みを保持', '表示順を保持'].map(name => ({target: 'T3', ok, name}));
function setup(t: TestContext, options: RuntimeOptions = {}) {
  let n = 0;
  const r = new Runtime({dir: ':memory:', runner: async () => checks(++n > 1), ...options});
  t.after(() => r.close());
  return r;
}

test('処理中の担当と Observer が別々の支援役を呼び、合流・再検証して変更前後を再生する', async t => {
  const r = setup(t);
  const s = await r.wait(r.start({mission}));
  const {events} = r.read(s.id);
  const joins = events.filter(e => e.type === 'role_joined');
  assert.equal(s.status, 'completed');
  assert.deepEqual(
    joins.map(e => [e.task, expectValue(e.review).request.from]),
    [
      ['Q1', ['T3']],
      ['A1', ['observer']]
    ]
  );
  assert.equal(s.searchUsed, 0);
  assert.equal(s.plan.searches, 3);
  assert.equal(s.rev, 1);
  assert.equal(s.iteration, 2);
  assert.deepEqual(validate(s.plan.tasks), []);
  assert.equal(members(s.plan).length, 8);
  for (const [i, e] of joins.entries()) {
    const old = project(s.plan, events.slice(0, e.seq - 1));
    const current = project(s.plan, events.slice(0, e.seq));
    assert.equal(members(old.plan).length, 6 + i);
    assert.equal(members(current.plan).length, 7 + i);
    assert.equal(current.joins.filter(j => expectValue(j.review).approved).length, i + 1);
    assert.ok(!Object.values(old.nodes).some(n => n.task?.id === e.task));
    assert.equal(events[e.seq].type, 'observer_brief');
    assert.ok(expectValue(events[e.seq].profile).tasks.some(t => t.id === e.task));
    assert.ok(expectValue(e.review).approved && expectValue(e.review?.required) <= expectValue(e.review?.remaining));
    assert.ok(e.review?.work);
    assert.equal(
      e.review.work.reduce((sum, w) => sum + w.ceiling, 0),
      e.review.required
    );
    assert.ok(e.review.work.some(w => w.task === 'T5'));
  }
  const final = project(s.plan, events);
  assert.equal(final.completed, 10);
  assert.equal(final.nodes.review.calls.length, 2);
  assert.equal(final.nodes.advisor.calls.length, 1);
  assert.equal(final.nodes.ui.calls.length, 1);
  assert.equal(final.nodes.data.calls.length, 2);
  const pipe = (id: string) => final.pipes.find(p => p.id === id);
  assert.equal(expectValue(pipe('advisor-data')).transfers.length, 1);
  assert.equal(pipe('advisor-ui'), undefined);
  assert.equal(expectValue(pipe('review-merge')).transfers.length, 2);
  assert.equal(expectValue(pipe('review-merge')?.transfers.at(-1)).files[0].source.iteration, 2);
  assert.ok(final.nodes.data.task);
  assert.deepEqual(final.nodes.data.task.deps, ['T1', 'A1']);
  assert.equal(final.nodes.data.task.effort, 'low');
  assert.ok(s.cost <= s.plan.config.budget);
  assert.equal(
    events.filter(e => e.type === 'usage').reduce((sum, e) => sum + expectValue(e.cost), 0),
    s.cost
  );
  const first = r.textFiles(s.id, 1, 1),
    last = r.textFiles(s.id, 1, 2);
  assert.match(first['review.json'], /模擬実行/);
  assert.match(last['review.json'], /模擬実行/);
  assert.ok(
    events
      .filter(e => e.task === 'T4' && e.type === 'start')
      .every(e => expectValue(e.inputs).some(i => i.task === 'Q1'))
  );
  assert.equal(last['README.md'], undefined);
  assert.ok(!first['advice.json'] && last['advice.json']);
});

test('残予算不足なら支援を見送り、元の作業と必須の修正を完了する', async t => {
  const r = setup(t);
  const p = plan({mission});
  const required = p.estimate + p.tasks.filter(t => ['T3', 'T4'].includes(t.id)).reduce((sum, t) => sum + t.cost, 0);
  const s = await r.wait(r.start({mission, budget: required}));
  assert.equal(s.status, 'completed');
  assert.equal(s.cost, required);
  const {events} = r.read(s.id);
  assert.ok(events.every(e => !['A1', 'Q1'].includes(e.task ?? '')));
  const rejected = events.filter(e => e.type === 'join_declined');
  assert.deepEqual(
    rejected.map(e => expectValue(e.review).request.role),
    ['Reviewer', 'UserReviewer', 'Advisor']
  );
  assert.ok(
    rejected.every(
      e => expectValue(e.review?.required) > expectValue(e.review?.remaining) && !expectValue(e.review).approved
    )
  );
  assert.ok(!s.plan.tasks.some(t => t.join));
  assert.equal(members(s.plan).length, 6);
});

test('単一構成を維持し、共通モデルでは同じモデルで参加、権限外の要請は拒否', async t => {
  for (const mode of ['single', 'uniform']) {
    const r = setup(t);
    const s = await r.wait(r.start({mode, budget: 100000}));
    assert.equal(s.status, 'completed');
    assert.equal(new Set(s.plan.tasks.filter(t => t.quality).map(t => t.model)).size, 1);
    const event = r.read(s.id).events.find(e => e.review);
    if (mode === 'single') {
      assert.equal(event, undefined);
      assert.equal(members(s.plan).length, 1);
    } else {
      assert.ok(event?.review);
      assert.equal(event.review.approved, true);
      assert.equal(expectValue(s.plan.tasks.find(t => t.role === 'Advisor')).model, s.plan.tasks[0].model);
    }
    for (const role of ['Observer', 'Researcher', 'Owner', '__proto__', 'unknown']) {
      const before = structuredClone(s);
      assert.equal(reviewJoin(s, {role, reason: '権限確認'}, {}, [], []).review.approved, false);
      assert.deepEqual(s, before);
    }
  }
  assert.throws(() => parseDecision('T3', '{"update":"return s","support":"Owner","allow":[".env"]}'));
  assert.throws(() => parseDecision('T3', '{"update":"return s","support":"Owner"}'));
});

test('Single と途中参加オフは予算に余裕があっても参加を要請せず、元の担当で修正します', async t => {
  const request = '利用者視点の評価も行うタスク管理ツールを作成してください。';
  const enabled = plan({mission: request, strategy: 'hierarchical'});
  assert.equal(enabled.config.allowJoins, true);
  assert.ok(enabled.budgetEstimate);
  assert.ok(enabled.budgetEstimate.userReview);
  const invalid = {allowJoins: false};
  Reflect.set(invalid, 'allowJoins', 'false');
  assert.throws(() => plan(invalid), /実行条件/);
  for (const options of [
    {mission: request, strategy: 'single', allowJoins: true},
    {mission: 'シンプルなタスク管理ツールを作成', strategy: 'auto', allowJoins: true},
    {mission, mode: 'single'},
    {mission: request, strategy: 'hierarchical', allowJoins: false},
    {mission, strategy: 'swarm', allowJoins: false}
  ]) {
    const r = setup(t, {inspectUser: async () => []});
    const s = await r.wait(r.start({...options, iterations: 2, budget: 1_000_000}));
    assert.equal(s.status, 'completed');
    assert.equal(s.iteration, 2);
    assert.equal(s.plan.config.allowJoins, false);
    if (options.allowJoins !== false) {
      assert.equal(s.plan.resolved, 'single');
      assert.deepEqual(
        members(s.plan).map(m => m.id),
        ['solo']
      );
    } else assert.ok(members(s.plan).length > 1);
    assert.ok(s.plan.budgetEstimate && s.report);
    assert.equal(s.plan.budgetEstimate.userReview, undefined);
    assert.ok(!s.plan.tasks.some(t => t.join));
    const explanation = s.plan.resolved === 'single' ? /Single .*総合担当1個体/ : /途中参加をオフ/;
    assert.match(markdown(s.report), explanation);
    for (const target of ['Manager', 'Reporter']) {
      const reply = askReport(r.db, s.id, {at: s.seq, question: '途中参加しない理由は？', target});
      assert.match(reply.answer, explanation);
    }
    assert.ok(
      !r.read(s.id).events.some(e => e.review || ['role_joined', 'join_declined', 'review_recheck'].includes(e.type))
    );
    s.done = ['T1', 'T2', 'T3'];
    s.iteration = 1;
    s.requests = [];
    queueSupport(s, {id: 'T1'}, {support: 'Advisor'});
    repairSupport(s, {issues: [{name: '確認', target: 'T2'}], repeated: 1});
    assert.deepEqual(s.requests, []);
    assert.equal(qualityRequest(s), undefined);
    s.requests = [{role: 'Reviewer', from: ['T3'], reason: '確認'}];
    assert.equal(readyRequest(s), undefined);
    assert.equal(reviewJoin(s, s.requests[0], {}, [], []).review.approved, false);
  }
});

test('途中介入でも Auto 選択の Single を保ち、途中参加オフの編成に役割を追加しません', async t => {
  const r = setup(t, {inspectUser: async () => [], runner: async () => checks(true)});
  for (const [strategy, options] of [
    ['single', {mission: 'シンプルなタスク管理ツールを作成'}],
    ['matrix', {strategy: 'matrix', allowJoins: false}]
  ] satisfies [string, MissionInput][]) {
    const id = r.start({...options, iterations: 1, budget: 300000, fault: false});
    r.control(id, 'pause');
    const before = await r.wait(id);
    assert.equal(before.status, 'paused');
    if (strategy === 'matrix') {
      assert.throws(() => r.control(id, 'steer', '優先度をWeb検索で調査してください。'), /途中参加.*Researcher/);
      assert.deepEqual(r.state(id).pending, []);
    }
    r.control(id, 'steer', '優先度に緊急を追加してください。');
    r.control(id, 'resume');
    const s = await r.wait(id);
    assert.equal(s.status, 'completed');
    assert.equal(s.plan.resolved, strategy);
    assert.equal(s.plan.config.strategy, options.strategy ?? 'auto');
    assert.equal(s.plan.config.allowJoins, false);
    assert.match(s.plan.config.mission, /緊急/);
    assert.deepEqual(
      members(s.plan).map(i => i.id),
      members(before.plan).map(i => i.id)
    );
    assert.ok(!r.read(id).events.some(e => e.review));
  }
});
