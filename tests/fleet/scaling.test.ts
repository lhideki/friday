import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {exportSnapshot} from '../../src/reporting/report-files.ts';
import {auditBatch} from '../../src/agents/audit.ts';
import type {Run, RunEvent} from '../../src/contracts/index.ts';
import {readyBatch} from '../../src/fleet/scaling.ts';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {proposeWorkers} from '../../src/fleet/worker-team.ts';
import {validate} from '../../src/planning/assignments.ts';
import {plan} from '../../src/planning/planner.ts';
import {retainParticipants} from '../../src/runtime/participation.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {createRun} from '../../src/runtime/state.ts';
import {project} from '../../web/fleet/observatory.ts';
import {counter} from '../fixtures/artifact-fixture.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const mission = 'スマホでの使いやすさと誤操作の取り消しを利用者の観点で評価し、タスク管理アプリを作成';
const reports = (ok: boolean) => [{target: 'T3', ok, name: '優先度を保持'}];
const checklist = (fail = -1) =>
  Array.from({length: 5}, (_, i) => ({name: '操作 ' + i, ok: i !== fail, target: i === 2 ? 'T3' : 'T2'}));
const ready = (s: Run) => s.plan.tasks.filter(t => t.role === 'UserReviewer');
const usage = (events: RunEvent[]) => events.filter(e => e.type === 'usage');
const changes = (events: RunEvent[], role: string) => events.flatMap(e => e.changes ?? []).filter(x => x.role === role);

test('予算と検証範囲に合わせて利用者役を集約し、修正時は必要な個体だけ再起動します', async t => {
  for (const [budget, count] of [
    [undefined, 3],
    [12000, 2],
    [10000, 1],
    [8000, 0]
  ]) {
    let runs = 0,
      inspections = 0;
    const r = new Runtime({
      dir: ':memory:',
      runner: async () => reports(++runs === 2),
      inspectUser: async () => checklist(++inspections === 1 ? 2 : -1)
    });
    t.after(() => r.close());
    const s = await r.wait(r.start({mission, budget}));
    const {events} = r.read(s.id);
    assert.equal(s.status, 'completed');
    assert.equal(s.iteration, 2);
    assert.deepEqual(s.pool, {});
    assert.deepEqual(validate(s.plan.tasks), []);
    assert.equal(ready(s).length, count);
    assert.equal(inspections, count ? 2 : 0);
    const join = events.find(e => e.review?.request.role === 'UserReviewer');
    assert.ok(join?.review?.manager && join?.review?.audit);
    assert.equal(join.review.desired, 3);
    assert.equal(join.review.granted, count);
    assert.equal(join.review.manager.role, 'Manager');
    assert.equal(join.review.audit.role, 'Observer');
    assert.equal(join.review.approved, !!count);
    assert.ok(count != null);
    if (count < 3) {
      const action = expectValue(events.find(e => e.intervention?.roleRequested === 'UserReviewer')).intervention;
      assert.ok(action);
      assert.equal(action.action, count ? 'consolidate' : 'decline');
      assert.ok(action.before.forecast > action.before.budget);
      if (count) assert.ok(action.after && action.after.forecast <= action.after.budget);
    }
    assert.deepEqual(
      changes(events, 'Worker').map(c => c.to),
      [2, 1, 0, 1, 0]
    );
    assert.equal(
      s.cost,
      usage(events).reduce((sum, e) => sum + expectValue(e.cost), 0)
    );
    assert.equal(
      Object.values(s.spending).reduce((sum, v) => sum + v, 0),
      s.cost
    );
    assert.ok(s.cost <= s.plan.config.budget);
    if (!count) continue;
    assert.deepEqual(
      ready(s)
        .flatMap(t => t.checkIndices)
        .sort(),
      [0, 1, 2, 3, 4]
    );
    assert.equal(s.userChecks.length, 5);
    assert.ok(s.userChecks.every(c => c.ok));
    assert.deepEqual(
      usage(events)
        .filter(e => e.purpose === 'generation' && expectValue(e.task).startsWith('U') && e.iteration === 2)
        .map(e => e.task),
      [count > 1 ? 'U2' : 'U1']
    );
    const users = changes(events, 'UserReviewer');
    assert.deepEqual(
      users.map(c => c.to),
      [...Array.from({length: count + 1}, (_, i) => count - i), 1, 0]
    );
    assert.ok(users.every(c => c.to <= c.max && expectValue(c.released).length === Math.max(0, c.from - c.to)));
    const frame = project(s.plan, events);
    const notes = Object.values(frame.nodes)
      .filter(n => n.support?.simulatedUser)
      .map(n => expectValue(n.support).note);
    assert.equal(new Set(notes).size, count);
    assert.ok(s.observation);
    assert.deepEqual(s.observation.issues, []);
    assert.ok(!events.some(e => e.type === 'usage' && e.agent === 'observer'));
  }
});

test('技術試験が合格していても利用者操作に失敗した画面を修正し、残予算の範囲で再確認します', async t => {
  let n = 0;
  const r = new Runtime({
    dir: ':memory:',
    runner: async () => reports(true),
    inspectUser: async () => checklist(++n === 1 ? 4 : -1)
  });
  t.after(() => r.close());
  const s = await r.wait(r.start({mission, budget: 50000, fault: false}));
  const {events} = r.read(s.id);
  const first = expectValue(events.find(e => e.advice)).advice;
  assert.ok(first);
  assert.equal(first.passed, first.total);
  assert.equal(first.decision, 'improve');
  assert.deepEqual(first.recipients, ['author']);
  assert.equal(first.issues[0].name, '操作 4');
  assert.equal(s.status, 'completed');
  assert.equal(s.iteration, 2);
  assert.ok(s.observation);
  assert.equal(s.observation.resolved, 1);
  for (const purpose of ['decision', 'generation']) {
    assert.equal(usage(events).filter(e => e.purpose === purpose && e.task === 'T3').length, 1);
    assert.equal(usage(events).filter(e => e.purpose === purpose && e.task === 'T2').length, 2);
  }
});

test('提供元からの参加依頼を統合し、指定された引き渡し先だけに所見を渡します', async t => {
  const {provider, chats, searches} = await fakeProvider(undefined, {
    T1: {...counter.T1, support: 'Advisor'},
    T2: {...counter.T2, support: 'Reviewer'},
    T3: {...counter.T3, support: 'Reviewer'}
  });
  const r = new Runtime({
    dir: ':memory:',
    provider,
    runner: async () => reports(true),
    inspectUser: async () => checklist()
  });
  t.after(() => r.close());
  const s = await r.wait(r.start({mission, budget: 1500000}));
  const {events} = r.read(s.id);
  assert.equal(s.status, 'completed');
  assert.equal(searches.length, 0);
  assert.deepEqual(
    events.filter(e => e.type === 'role_joined').map(e => [e.task, expectValue(e.review).request.from]),
    [
      ['A1', ['T1']],
      ['U1', ['T2']],
      ['Q1', ['T2', 'T3']]
    ]
  );
  const get = (id: string) => chats.find(c => c.task === id);
  assert.deepEqual(expectValue(get('T1')).schema.properties.support.enum, ['none', 'Advisor']);
  assert.deepEqual(expectValue(get('T2')).schema.properties.support.enum, ['none', 'Reviewer', 'UserReviewer']);
  for (const {task, prompt} of chats) {
    assert.equal(prompt.includes('助言です。'), ['T2', 'T3'].includes(task));
    assert.equal(prompt.includes('技術査読の所見です。'), task === 'T4');
    assert.equal(prompt.includes('保存の所見です。'), task === 'T4');
    assert.doesNotMatch(prompt, /<!doctype html>|localStorage\.setItem/);
  }
  assert.match(expectValue(get('Q1')).prompt, /"extension":"html","criteria":1,"bytes":\d+/);
  for (const task of ready(s))
    for (let i = 0; i < 5; i++) {
      assert.ok(task.checkIndices);
      assert.equal(expectValue(get(task.id)).prompt.includes('操作 ' + i), task.checkIndices.includes(i), task.id);
    }
  assert.equal(expectValue(get('U2')).schema.additionalProperties, false);
  assert.equal(chats.length, 9);
  assert.equal(
    s.cost,
    usage(events).reduce((sum, e) => sum + expectValue(e.cost), 0)
  );
});

test('途中参加後の停止と復帰で個体への指示を分離し、他の担当の確認結果を再利用します', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'friday-scaling-'));
  const {provider, chats} = await fakeProvider();
  const opts = {dir, provider, inspectUser: async () => checklist()};
  const first = new Runtime({
    ...opts,
    runner: async () => {
      first.control(id, 'pause');
      return reports(true);
    }
  });
  const id = first.start({mission, budget: 500000});
  assert.equal((await first.wait(id)).status, 'paused');
  const paused = expectValue(exportSnapshot(first.db, id));
  assert.ok(paused.activity);
  first.close();
  const r = new Runtime({...opts, runner: async () => reports(true)});
  t.after(() => r.close());
  const offset = chats.length;
  r.control(id, 'steer', '取り消し直後の状態を説明してください', 'user-reviewer-2');
  r.control(id, 'resume');
  const s = await r.wait(id);
  assert.equal(s.status, 'completed');
  assert.equal(s.rev, 2);
  assert.equal(ready(s).length, 3);
  assert.deepEqual(
    chats.slice(offset).map(c => c.task),
    ['U2', 'T4']
  );
  assert.deepEqual(
    chats.filter(c => c.prompt.includes('取り消し直後')).map(c => c.task),
    ['U2']
  );
  const {events} = r.read(id);
  const frame = project(s.plan, events);
  assert.equal(frame.nodes.usability1.reusedFrom, 1);
  assert.ok(frame.nodes.usability1.support?.checks && frame.nodes.usability3.support);
  assert.equal(frame.nodes.usability1.support.checks.length, 2);
  assert.equal(frame.nodes.usability3.support.simulatedUser, true);
  assert.equal(frame.nodes.usability2.reusedFrom, undefined);
  assert.deepEqual(exportSnapshot(r.db, id, paused.report.seq)?.activity, paused.activity);
  const users = expectValue(exportSnapshot(r.db, id)?.activity).rows.filter(row => row.name.startsWith('UserReviewer'));
  assert.equal(users.length, 3);
  for (const row of users) {
    assert.match(row.name, /[123]\/3$/);
    if (row.name.endsWith('2/3')) {
      assert.doesNotMatch(row.summary, /再利用/);
      assert.match(row.summary, /旧版.*利用者の視点.*利用者の視点/);
    } else assert.match(row.summary, /旧版.*再利用/);
  }
  assert.equal(s.spending['user-reviewer-2'], s.spending['user-reviewer-1'] * 2);
});

test('Worker の分担は実行時の定義を保存し、途中指示による再編でも同じ個体に引き継ぎます', () => {
  const options = {strategy: 'hierarchical', budget: 1_000_000};
  const original = plan(options);
  const brief = expectValue(original.observer);
  const approaches = expectValue(brief.workerApproaches);
  assert.deepEqual(approaches, taxonomy.instances.worker.approaches);
  assert.notEqual(approaches, taxonomy.instances.worker.approaches);
  approaches.splice(0, 2, '基準の確認', '独立案の確認');
  const next = plan(options);
  retainParticipants(original, next, []);
  const s = {...createRun(next, 'worker-roles', 0), briefing: next.observer};
  const owner = expectValue(next.tasks.find(t => t.id === 'T2'));
  const {stage, siblings} = proposeWorkers(s, owner, 2);
  assert.equal(siblings[0].perspective, '独立案の確認');
  for (const [i, task] of [owner, siblings[0]].entries()) {
    const member = expectValue(stage.plan.formation.instances.find(m => m.id === task.instance));
    assert.equal(member.role, 'Worker');
    assert.equal(member.behavior, approaches[i]);
  }
});

test('個体数と着手条件を独立に監査し、兼務や過剰な並列依頼を制限します', () => {
  const p = plan({strategy: 'hierarchical', budget: 1_000_000}),
    ui = p.tasks.find(t => t.id === 'T2'),
    data = p.tasks.find(t => t.id === 'T3');
  assert.ok(ui && data);
  const s = {...createRun(p, 'parallel', 0), briefing: p.observer, done: ['T1'], results: {T1: 'event'}};
  const extra = Array.from({length: 9}, (_, i) => ({...ui, id: 'extra-' + i, instance: 'worker-' + (i + 3)}));
  p.tasks.push(...extra);
  assert.ok(p.observer);
  p.observer.tasks.push(...extra);
  const workers = [ui, data, ...extra];
  const first = readyBatch(s);
  assert.deepEqual(first, workers.slice(0, 10));
  const limited = {...s, briefing: {...p.observer, workerLimit: 3}};
  assert.deepEqual(readyBatch(limited), workers.slice(0, 3));
  assert.equal(
    auditBatch(
      limited,
      first.slice(0, 4).map(t => ({t, cap: t.cost}))
    ).stop,
    'strategy'
  );
  assert.equal(
    auditBatch(
      s,
      first.map(t => ({t, cap: t.cost}))
    ).stop,
    null
  );
  assert.equal(
    auditBatch(
      s,
      first.map(t => ({t, cap: p.config.budget}))
    ).stop,
    'budget'
  );
  assert.equal(
    auditBatch(
      s,
      workers.map(t => ({t, cap: t.cost}))
    ).stop,
    'strategy'
  );
  s.running = first.map(t => t.id);
  assert.deepEqual(readyBatch(s), []);
  assert.equal(auditBatch(s, [{t: extra[8], cap: extra[8].cost}]).stop, 'strategy');
  s.done.push(expectValue(s.running.shift()));
  assert.deepEqual(readyBatch(s), [extra[8]]);
  s.running = [];
  s.done = ['T1'];
  assert.equal(readyBatch({...s, plan: {...p, resolved: 'single'}}).length, 1);
  extra[0].after = ['unknown'];
  assert.ok(validate(p.tasks).some(s => s.includes('依存関係')));
});
