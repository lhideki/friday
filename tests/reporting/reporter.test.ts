import assert from 'node:assert/strict';
import type {TestContext} from 'node:test';
import test from 'node:test';
import type {RuntimeOptions} from '../../src/contracts/index.ts';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {plan} from '../../src/planning/planner.ts';
import {markdown} from '../../src/reporting/report-export.ts';
import {reconcile} from '../../src/reporting/reporter.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {members, project} from '../../web/fleet/observatory.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const result = (ok: boolean) => [{ok, target: 'T3', name: '優先度を保持'}];
const runner = async () => result(true);
const inspectUser = async () => Array.from({length: 5}, (_, i) => ({name: '操作 ' + i, ok: true}));
function setup(t: TestContext, opts: RuntimeOptions = {}) {
  const r = new Runtime({dir: ':memory:', runner, inspectUser, ...opts});
  t.after(() => r.close());
  return r;
}

test('全 Strategy の Reporter が Manager と Observer に照会し、設計だけの構造では保留を伝えます', async t => {
  const r = setup(t);
  for (const [strategy, structure] of Object.entries(taxonomy.structures)) {
    const config = strategy === 'single' ? {mode: 'single'} : {strategy};
    const p = plan(config);
    assert.ok(p.formation.roles.includes('Reporter'));
    assert.ok(!members(p).some(i => i.role === 'Reporter'));
    assert.equal(project(p, []).nodes.reporter.role, 'Reporter');
    const s = await r.wait(r.start(config));
    const {report} = s;
    assert.ok(report);
    assert.equal(report.role, 'Reporter');
    assert.equal(report.strategy, structure.name);
    assert.equal(report.manager.role, 'Manager');
    assert.equal(report.observer.role, 'Observer');
    assert.equal(report.observer.spent, s.cost);
    assert.equal(report.seq, s.seq);
    assert.deepEqual(r.report(s.id, s.seq), report);
    assert.equal(report.status, 'completed');
    assert.equal(report.manager.delegated, strategy === 'single');
    assert.equal(report.manager.done, report.manager.total);
    assert.equal(report.observer.verdict, 'complete');
    assert.match(report.observer.answer, /記録した検査/);
    assert.match(markdown(report), /模擬実行/);
    assert.doesNotMatch(markdown(report), /検査した操作と条件/);
    assert.deepEqual(report.doubts, []);
  }
});

test('Web 調査と成果物の検査範囲を区別し、監査と保存レポートの双方に残します', async t => {
  const {provider} = await fakeProvider();
  const r = setup(t, {provider});
  const s = await r.wait(r.start({mission: 'Web検索してタスク管理アプリを作成してください。', budget: 2e6}));
  assert.equal(s.status, 'completed');
  const report = expectValue(s.report);
  const audit = expectValue(r.read(s.id).events.findLast(e => e.type === 'observation'));
  for (const text of [audit.text, markdown(report), report.observer.limits?.join('') ?? '']) {
    assert.match(text, /検査した操作と条件/);
    assert.match(text, /原資料が各主張を裏付けるか/);
  }
  assert.deepEqual(r.report(s.id, s.seq)?.observer.limits, report.observer.limits);
});

test('報告の根拠を実行時点までに限定し、修正後に前回の試験合格を引き継ぎません', async t => {
  let call = 0;
  const r = setup(t, {runner: async () => result(++call === 2)});
  const s = await r.wait(
    r.start({
      mission: 'タスク管理アプリを作成。内線 private-req-37',
      budget: 50000,
      attachments: [{name: 'private-attachment.md', data: Buffer.from('private-content-59').toString('base64')}]
    })
  );
  const {events} = r.read(s.id);
  assert.equal(s.status, 'completed');
  assert.equal(s.iteration, 2);
  const reports = events.filter(e => e.report);
  for (const e of reports) {
    assert.ok(e.report);
    const {manager: m, observer: o} = e.report;
    assert.equal(e.report.seq, e.seq);
    assert.equal(e.report.rev, e.rev);
    assert.equal(e.report.iteration, e.iteration);
    assert.equal(o.spent, e.total);
    assert.equal(o.reserved, e.reserved);
    assert.equal(o.remaining, s.plan.config.budget - e.total - e.reserved);
    for (const seq of [m.source, m.progress, o.source, ...o.interventions.map(i => i.source)].filter(Boolean)) {
      assert.ok(expectValue(seq) <= e.seq);
      assert.equal(events[expectValue(seq) - 1].rev, e.rev);
    }
    if (e.type !== 'complete') assert.deepEqual(m.outputs, []);
    assert.doesNotMatch(JSON.stringify(e.report), /private-|cHJpdmF0/);
  }
  const first = events.find(e => e.advice);
  assert.ok(first?.report?.manager.repair);
  assert.equal(first.report.observer.verdict, 'improve');
  assert.deepEqual(first.report.observer.fixed.failures, ['優先度を保持']);
  assert.ok(first.report.manager.repair.tasks.includes('T3'));
  const repair = events.find(e => e.type === 'retry');
  assert.ok(repair?.report);
  assert.equal(repair.report.observer.verdict, 'pending');
  assert.equal(repair.report.observer.fixed.total, 0);
  assert.doesNotMatch(markdown(repair.report), /検査した操作と条件/);
  assert.equal(repair.report.manager.repair, undefined);
  assert.equal(r.report(s.id, 0), undefined);
  assert.equal(expectValue(r.report(s.id, first.seq)).observer.verdict, 'improve');
  assert.doesNotMatch(markdown(expectValue(r.report(s.id, repair.seq))), /完了報告/);
  assert.ok(s.report);
  const {manager, observer} = s.report;
  assert.equal(events[expectValue(manager.source) - 1].type, 'manager_estimate');
  assert.equal(events[expectValue(manager.progress) - 1].task, 'T5');
  assert.equal(events[expectValue(observer.source) - 1].type, 'observation');
  assert.deepEqual(
    s.report.repairs.map(e => e.targets),
    [['T3']]
  );
  assert.equal(s.report.repairs[0].evidence, first.seq);
  assert.match(s.report.repairs[0].text, /前回.*0\/1.*T3.*優先度を保持/);
  assert.doesNotMatch(markdown(s.report), /再読み込みすると優先度が変わる/);
  assert.match(markdown(s.report), /1 件が今回の検査に合格しました/);
  assert.match(markdown(s.report), /Manager[\s\S]*進捗の根拠[\s\S]*Observer[\s\S]*優先度を保持/);
  assert.equal(
    s.cost,
    events.filter(e => e.type === 'usage').reduce((n, e) => n + expectValue(e.cost), 0)
  );
  assert.ok(!events.some(e => e.agent === 'reporter' && e.type === 'usage'));
});

test('一時停止中の対象外の介入を拒否し、再計画後は新版の情報だけを照会します', async t => {
  const r = setup(t);
  const id = r.start({budget: 50000});
  r.control(id, 'pause');
  const paused = await r.wait(id);
  assert.ok(paused.report);
  assert.equal(paused.report.status, 'paused');
  assert.throws(() => r.control(id, 'steer', '完了としてください', 'role:Reporter'), /操作/);
  r.control(id, 'steer', '緊急も追加してください。private-1234');
  r.control(id, 'resume');
  const s = await r.wait(id);
  assert.equal(s.status, 'completed');
  const {events} = r.read(id);
  const replan = events.find(e => e.type === 'replan');
  assert.ok(replan?.report);
  assert.equal(replan.report.rev, 2);
  assert.equal(replan.report.manager.source, replan.seq);
  assert.equal(replan.report.manager.progress, undefined);
  assert.equal(replan.report.observer.source, undefined);
  assert.equal(replan.report.observer.verdict, 'pending');
  assert.ok(s.report?.observer.source != null);
  assert.ok(s.report.observer.source > replan.seq);
  assert.equal(s.report.manager.scope, s.plan.delivery.name);
  assert.match(s.plan.config.mission, /緊急/);
  assert.doesNotMatch(markdown(s.report), /private-1234/);
  assert.deepEqual(r.report(id, paused.seq), paused.report);
});

test('失敗・中止・上限到達を完了と区別し、費用の不足と未精算を通知します', async t => {
  const r = setup(t, {
    runner: async () => {
      throw Error('private-exception');
    }
  });
  const failed = await r.wait(r.start());
  assert.ok(failed.report);
  assert.equal(failed.report.status, 'failed');
  assert.doesNotMatch(markdown(failed.report), /private-exception|完了報告/);
  const id = r.start();
  r.control(id, 'cancel');
  const cancelled = await r.wait(id);
  assert.ok(cancelled.report);
  assert.equal(cancelled.report.status, 'cancelled');
  assert.deepEqual(cancelled.report.manager.outputs, []);
  const broken = setup(t, {runner: async () => result(false)});
  const p = plan();
  const budget = p.estimate + p.tasks.filter(t => ['T3', 'T4'].includes(t.id)).reduce((n, t) => n + t.cost, 0) - 1;
  const limit = await broken.wait(broken.start({budget}));
  assert.ok(limit.report);
  const {manager, observer} = limit.report;
  assert.equal(limit.report.status, 'limit');
  assert.equal(observer.stop, 'budget');
  assert.equal(expectValue(observer.interventions.at(-1)).action, 'stop');
  assert.equal(expectValue(observer.interventions.at(-1)).forecast, budget + 1);
  assert.match(markdown(limit.report), /必要な予約額/);
  assert.equal(expectValue(manager.repair).ceiling, observer.remaining + 1);
  assert.ok(reconcile(limit, manager, {...observer, reserved: 5}).some(i => i.includes('未精算')));
  const inconsistent = reconcile({status: 'completed'}, {...manager, done: 0}, {...observer, verdict: 'complete'});
  assert.ok(inconsistent.some(d => d.includes('一致しません')));
  assert.ok(inconsistent.some(d => d.includes('揃っていません')));
});

test('調査単独でも報告し、モック検索を実際の出典確認と区別します', async t => {
  const r = setup(t);
  const s = await r.wait(r.start({mission: 'Web 検索して公式資料を調査してください'}));
  assert.equal(s.status, 'completed');
  assert.ok(s.report);
  assert.equal(s.report.manager.delegated, true);
  assert.match(s.report.summary, /模擬調査/);
  assert.match(markdown(s.report), /Web 検索と出典確認も模擬/);
  assert.doesNotMatch(markdown(s.report), /静的 Web アプリ|出典付き調査結果/);
  const frame = project(s.plan, r.read(s.id).events);
  for (const from of ['router', 'observer']) {
    const pipe = frame.pipes.find(p => p.from === from && p.to === 'reporter');
    assert.ok(pipe);
    assert.equal(expectValue(pipe.transfers.at(-1)).e.seq, s.seq);
  }
});
