import assert from 'node:assert/strict';
import type {TestContext} from 'node:test';
import test from 'node:test';
import {auditBatch} from '../../src/agents/audit.ts';
import type {Provider, Runner} from '../../src/contracts/index.ts';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {plan} from '../../src/planning/planner.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {createRun} from '../../src/runtime/state.ts';
import {members, project} from '../../web/fleet/observatory.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const check = (ok: boolean) => ({ok, target: 'T3', name: '優先度を保持'});
function runtimeFor(t: TestContext, runner: Runner, provider?: Provider) {
  const r = new Runtime({dir: ':memory:', runner, provider});
  t.after(() => r.close());
  return r;
}

test('全構造に共通の Observer が編成を把握し、調査の必要時だけ各構造の受取役に渡す', () => {
  for (const [id, structure] of Object.entries(taxonomy.structures)) {
    const opts = id === 'single' ? {mode: 'single'} : {strategy: id};
    const base = plan(opts);
    assert.ok(base.observer && base.budgetEstimate);
    assert.equal(base.observer.allowJoins, id !== 'single');
    assert.ok(base.formation.roles.includes('Observer'));
    assert.ok(base.formation.onDemand.includes('Researcher'));
    assert.equal(base.formation.onDemand.includes('ToolMaker'), id !== 'single');
    if (id !== 'single' && id !== 'hierarchical') {
      const assigned = base.tasks.filter(task => task.duty);
      assert.ok(assigned.length > 0, id);
      assert.ok(
        assigned.every(task => task.cooperation?.includes(structure.definition)),
        id
      );
    }
    assert.equal(base.formation.research.count, 0);
    assert.ok(!members(base).some(i => i.role === 'Observer'));
    const p = plan({...opts, mission: 'Web検索してタスク管理ツールを作成'});
    assert.ok(p.observer && p.budgetEstimate);
    assert.equal(p.observer.strategy, id);
    assert.equal(p.observer.definition, structure.definition);
    assert.equal(p.observer.topology, taxonomy.topologies[structure.topology].name);
    assert.equal(p.formation.research.recipient, structure.researchTo);
    assert.equal(p.formation.research.count, 1, id);
    assert.ok(p.formation.roles.includes('Researcher'));
    const frame = project(p, []);
    assert.equal(frame.nodes.observer.role, 'Observer');
    assert.equal(p.searches, 1);
    assert.deepEqual(p.issues, []);
    assert.ok(p.budgetEstimate.recommended > base.budgetEstimate.recommended);
    const multi = plan({...opts, mission: 'Researcher 3名で Web 検索してタスク管理ツールを作成'});
    assert.equal(multi.searches, id === 'single' ? 1 : 3);
    const owner = multi.tasks.find(t => t.id === 'T1');
    assert.equal(expectValue(owner).duty ?? expectValue(owner).role, structure.researchTo);
    assert.ok(owner);
    assert.deepEqual(
      owner.deps,
      multi.tasks.filter(t => t.webSearch).map(t => t.id)
    );
    assert.ok(multi.budgetEstimate);
    if (id !== 'single') assert.ok(multi.budgetEstimate.recommended > p.budgetEstimate.recommended);
  }
});

test('全構造で途中参加オフの設定を監査し、初期の調査は維持します', () => {
  for (const strategy of Object.keys(taxonomy.structures)) {
    const p = plan({strategy, mission: 'Web検索してタスク管理ツールを作成', allowJoins: false});
    assert.ok(p.observer);
    assert.equal(p.observer.allowJoins, false);
    assert.equal(p.searches, 1);
    const s = {...createRun(p, 'observer', 0), briefing: p.observer};
    assert.equal(auditBatch(s, []).stop, null, strategy);
    expectValue(p.tasks.find(t => t.id === 'T2')).join = {targets: ['T4'], role: 'Worker', reason: '途中参加の監査'};
    const audit = auditBatch(s, []);
    assert.equal(audit.stop, 'strategy', strategy);
    assert.match(audit.violations.join(' '), /途中参加が無効/);
  }
});

test('単一・共通・役割別で編成把握の後に監査し、同じ基準を各開始イベントから追跡できる', async t => {
  const r = runtimeFor(t, async () => [check(true)]);
  for (const mode of ['single', 'uniform', 'fleet']) {
    const s = await r.wait(r.start({mode, fault: false}));
    assert.equal(s.status, 'completed');
    const {events} = r.read(s.id);
    const brief = events.find(e => e.type === 'observer_brief');
    assert.ok(brief?.profile);
    assert.equal(brief.seq, 2);
    assert.equal(brief.profile.strategy, s.plan.resolved);
    assert.ok(
      brief.profile.focus.some(text =>
        text.includes(mode === 'single' ? '順次' : mode === 'uniform' ? '同じモデル' : 'Manager')
      )
    );
    assert.deepEqual(
      events.filter(e => e.type === 'observation').map(e => expectValue(e.advice).decision),
      mode === 'fleet' ? ['enhance', 'complete'] : ['complete']
    );
    for (const e of events.filter(e => ['observer_audit', 'observation'].includes(e.type))) {
      assert.equal(e.agent, 'observer');
      const current = events.findLast(b => b.type === 'observer_brief' && b.seq < e.seq);
      assert.ok(current);
      assert.equal(e.brief, current.event_id);
      assert.ok(e.seq > brief.seq);
      assert.equal(e.cost, undefined);
    }
    for (const e of events.filter(e => e.type === 'start')) {
      assert.ok(e.batch != null);
      const audit = events[e.batch - 2];
      assert.equal(audit.type, 'observer_audit');
      assert.ok(audit.audit);
      assert.ok(audit.audit.work.some(job => job.task === e.task));
      assert.ok(audit.audit.required <= audit.audit.remaining);
    }
    assert.ok(s.observation);
    assert.equal(s.observation.decision, 'complete');
    assert.equal(s.observation.required, 0);
    assert.equal(s.iteration, mode === 'fleet' ? 2 : 1);
  }
});

test('修正だけ払えて統合まで払えなければ追加起動せず、必要額に一致すれば改善を実行する', async t => {
  const p = plan();
  const repair =
    expectValue(p.tasks.find(t => t.id === 'T3')).cost + expectValue(p.tasks.find(t => t.id === 'T4')).cost;
  for (const gap of [1, 0]) {
    let count = 0;
    const r = runtimeFor(t, async () => [check(++count === 2)]);
    const s = await r.wait(r.start({budget: p.estimate + repair - gap}));
    const {events} = r.read(s.id);
    const decisions = events.filter(e => e.type === 'observation');
    const first = decisions[0].advice;
    assert.ok(first);
    assert.equal(first.required, repair);
    assert.equal(first.shortfall, gap);
    assert.deepEqual(first.recipients, ['cases']);
    assert.deepEqual(
      first.work.map(w => w.task),
      ['T3', 'T4', 'T5']
    );
    assert.equal(first.remaining, repair - gap);
    assert.equal(events.filter(e => e.type === 'start' && e.task === 'T3').length, gap ? 1 : 2);
    if (gap) {
      assert.equal(first.decision, 'stop');
      assert.equal(first.stop, 'budget');
      assert.equal(s.status, 'limit');
      assert.equal(s.cost, p.estimate);
      assert.equal(s.iteration, 1);
      assert.ok(r.textFiles(s.id, 1, 1)['tests.json']);
    } else {
      assert.equal(first.decision, 'improve');
      assert.equal(s.status, 'completed');
      assert.equal(s.cost, s.plan.config.budget);
      assert.ok(s.observation);
      assert.equal(s.observation.resolved, 1);
      assert.equal(s.observation.remaining, 0);
      const before = project(s.plan, events.slice(0, decisions[0].seq - 1));
      const after = project(s.plan, events.slice(0, decisions[0].seq));
      assert.equal(before.observations.length, 0);
      assert.equal(expectValue(after.observations.at(-1)?.advice).decision, 'improve');
      assert.equal(project(s.plan, events).observations.length, 2);
    }
  }
});

test('同一の未解決項目を指摘し、残予算があっても反復上限を守る', async t => {
  const r = runtimeFor(t, async () => [check(false)]);
  const s = await r.wait(r.start({budget: 200000, iterations: 3}));
  assert.equal(s.status, 'limit');
  assert.equal(s.iteration, 3);
  const history = r
    .read(s.id)
    .events.filter(e => e.advice)
    .map(e => e.advice);
  assert.deepEqual(
    history.map(a => expectValue(a).decision),
    ['improve', 'improve', 'stop']
  );
  assert.deepEqual(
    history.map(a => expectValue(a).repeated),
    [0, 1, 1]
  );
  assert.ok(s.observation);
  assert.equal(s.observation.stop, 'iterations');
  assert.ok(s.observation.remaining > s.observation.required);
});

test('再編成で前の監査基準を破棄し、担当や依存関係が異なると監査を通さない', async t => {
  const r = runtimeFor(t, async () => [check(true)]);
  const id = r.start({budget: 50000});
  r.control(id, 'pause');
  await r.wait(id);
  r.control(id, 'steer', '優先度に緊急を追加', 'author');
  r.control(id, 'resume');
  const s = await r.wait(id);
  const events = r.read(id).events;
  const profiles = events.filter(e => e.type === 'observer_brief');
  assert.deepEqual(
    profiles.map(e => e.rev),
    [1, 2, ...events.filter(e => e.type === 'role_joined').map(e => e.rev)]
  );
  assert.ok(expectValue(profiles.at(-1)?.profile).tasks.some(t => t.role === 'Reviewer'));
  for (const e of events.filter(e => e.brief))
    assert.equal(e.brief, expectValue(profiles.findLast(b => b.seq < e.seq && b.rev === e.rev)).event_id);
  const merge = expectValue(s.plan.tasks.find(task => task.id === 'T4'));
  const prior = structuredClone(s);
  const bad = auditBatch({...s, done: []}, [{t: {...merge, instance: 'other'}, cap: 1}]);
  assert.equal(bad.stop, 'strategy');
  assert.ok(bad.violations.length >= 2);
  assert.deepEqual(s, prior);
});

test('比較用の単一構成は総合担当が Web 調査を兼務し、共通の生成モデルと判定を使います', async t => {
  const {provider, chats, searches} = await fakeProvider();
  const r = runtimeFor(t, async () => [check(true)], provider);
  const s = await r.wait(r.start({mode: 'single', mission: 'Web 検索してタスク管理ツールを作成'}));
  assert.equal(s.status, 'completed');
  assert.deepEqual(
    members(s.plan).map(i => i.id),
    ['solo']
  );
  assert.deepEqual(members(s.plan)[0].roles, ['Researcher', 'Generalist']);
  assert.equal(new Set(s.plan.tasks.filter(t => t.quality).map(t => t.model)).size, 1);
  assert.equal(chats.length, 4);
  assert.equal(searches.length, 1);
  assert.ok(s.byApi && s.observation);
  assert.equal(s.byApi.decisions.count, 5);
  assert.equal(s.observation.decision, 'complete');
});

test('単一構成は実行可能な Strategy で、モデルの割当・比較条件から独立しています', async t => {
  assert.equal(taxonomy.structures.single.stage, 'runtime');
  for (const text of ['シンプルな', '小規模な', '単一エージェントで', '1個体で', '単一構成で', 'single agent で']) {
    const p = plan({mission: text + 'タスク管理ツールを作成'});
    assert.equal(p.resolved, 'single', text);
    assert.deepEqual(p.issues, []);
    assert.deepEqual(
      members(p).map(i => i.id),
      ['solo']
    );
    assert.ok(p.tasks.filter(t => t.quality).every(t => expectValue(t.models).decision));
    assert.ok(new Set(p.tasks.filter(t => t.quality).map(t => t.model)).size > 1);
    assert.deepEqual(expectValue(p.tasks.find(t => t.id === 'T3')).deps, ['T1', 'T2']);
    assert.equal(p.formation.topology, 'solo');
    assert.deepEqual(p.formation.protocols, ['sequential']);
  }
  assert.equal(plan().resolved, 'hierarchical');
  assert.equal(plan({mission: '最小限のタスク管理ツールを作成', strategy: 'hierarchical'}).resolved, 'hierarchical');
  assert.equal(plan({mission: 'シンプルなタスク管理ツールを相互評価'}).resolved, 'swarm');
  const combined = plan({strategy: 'single', mission: 'Researcher 2名でWeb 検索'});
  assert.deepEqual(combined.issues, []);
  assert.equal(combined.searches, 1);
  assert.equal(combined.tasks[0].instance, 'solo');
  assert.ok(combined.tasks[0].perspective != null && combined.researchReason != null);
  assert.match(combined.tasks[0].perspective, /公式資料.*事例/);
  assert.match(combined.researchReason, /2 観点/);
  const uniform = plan({strategy: 'single', mode: 'uniform'});
  assert.equal(new Set(uniform.tasks.filter(t => t.quality).map(t => t.model)).size, 1);
  assert.ok(uniform.tasks.filter(t => t.quality).every(t => expectValue(t.models?.decision).api === 'decisions'));
  const {provider, decisions, chats, searches} = await fakeProvider();
  const r = runtimeFor(t, async () => [check(true)], provider);
  const s = await r.wait(r.start({strategy: 'single', mission: 'Web検索してタスク管理ツールを作成'}));
  assert.equal(s.status, 'completed');
  assert.deepEqual(
    members(s.plan).map(i => i.id),
    ['solo']
  );
  assert.ok(s.plan.formation.research.shared);
  assert.deepEqual(s.plan.formation.instances[0].roles, ['Researcher', 'Generalist']);
  const only = plan({strategy: 'single', mission: 'Web検索で公式仕様を調査してください。'});
  assert.deepEqual(members(only)[0].roles, ['Researcher', 'Generalist']);
  assert.equal(searches.length, 1);
  assert.equal(chats.length, 4);
  assert.equal(decisions.length, 5);
  const events = r.read(s.id).events;
  const starts = events.filter(e => e.type === 'start' && e.model !== 'code');
  assert.deepEqual(
    starts.map(e => e.task),
    ['R1', 'T1', 'T2', 'T3', 'T4']
  );
  assert.equal(new Set(starts.map(e => e.batch)).size, 5);
  assert.ok(starts.every(e => e.instance === 'solo'));
  assert.ok(s.report);
  assert.equal(s.report.manager.participants, 1);
  assert.equal(s.report.manager.delegated, true);
  assert.ok(!events.some(e => e.type === 'role_joined'));
  assert.ok(events.every(e => e.total + e.reserved <= s.plan.config.budget));
});
