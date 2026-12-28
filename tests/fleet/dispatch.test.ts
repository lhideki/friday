import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import type {TestContext} from 'node:test';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fleetCheck} from '../../src/cli/fleet-check.ts';
import type {Provider} from '../../src/contracts/index.ts';
import type {DispatchEvent} from '../../src/fleet/dispatch.ts';
import {dispatchPolicy, priorityQueue, route, take} from '../../src/fleet/dispatch.ts';
import {readyBatch} from '../../src/fleet/scaling.ts';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {plan} from '../../src/planning/planner.ts';
import {createTask} from '../../src/planning/task.ts';
import {resumeReview} from '../../src/runtime/replan.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {createRun} from '../../src/runtime/state.ts';
import {concurrentGroups, coordination} from '../../src/shared/coordination.ts';
import {counter} from '../fixtures/artifact-fixture.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {decisionResponse, fakeProvider} from '../fixtures/research-fixture.ts';

const setup = (t: TestContext, provider: Provider) => {
  const r = new Runtime({
    dir: ':memory:',
    provider,
    runner: async () => [{name: '試験', target: 'T2', ok: true}],
    inspectUser: async () => Array(5).fill({name: '操作確認', ok: true})
  });
  t.after(() => r.close());
  return r;
};
const options = {mission: 'タスク管理アプリを作成してください。', budget: 1000000, languageRoles: true, iterations: 1};
const fit = {role: 'Researcher', topic: '制約と反証', reason: '保存機能の制約について公式資料の根拠が不足しています。'};
const design = counter.T1;
const beforeTimeout = <T>(promise: Promise<T>) =>
  Promise.race([
    promise,
    delay(2500, undefined, {ref: false}).then(() => {
      throw Error('合流条件を確認してください。');
    })
  ]);

test('判定の失敗理由が偽値でも同じ担当へ再送せず、送信済みの予約だけを残します', async t => {
  for (const reason of [false, 0, '', NaN, null, undefined]) {
    let attempts = 0;
    const {provider, chats} = await fakeProvider(undefined, {}, () => {
      if (++attempts > 1) throw Error('再送を検出しました。');
      throw reason;
    });
    const r = setup(t, provider);
    const id = r.start({mission: options.mission, budget: options.budget, iterations: 1});
    const state = await r.wait(id);
    const {events} = r.read(id);
    const sent = events.filter(e => e.type === 'model_call');
    assert.equal(attempts, 1);
    assert.equal(state.status, 'failed');
    assert.deepEqual(
      sent.map(e => [e.task, e.api]),
      [['T1', 'decisions']]
    );
    assert.equal(state.reserved, sent[0].cap);
    assert.equal(state.cost, 0);
    assert.equal(chats.length, 0);
    assert.equal(events.at(-1)?.type, 'error');
    assert.throws(() => r.control(id, 'resume'));
  }
});

test('生成の失敗理由が空文字でも、確定した判定をやり直さず生成の予約を保ちます', async t => {
  let attempts = 0;
  const {provider, decisions} = await fakeProvider(undefined, {}, undefined, () => {
    if (++attempts > 1) throw Error('再送を検出しました。');
    throw '';
  });
  const r = setup(t, provider);
  const id = r.start({mission: options.mission, budget: options.budget, iterations: 1});
  const state = await r.wait(id);
  const {events} = r.read(id);
  const sent = events.filter(e => e.type === 'model_call');
  assert.equal(state.status, 'failed');
  assert.equal(attempts, 1);
  assert.equal(decisions.length, 1);
  assert.equal(sent.length, 2);
  assert.equal(state.reserved, sent[1].cap);
  assert.equal(state.cost, 10);
  assert.deepEqual(
    events.filter(e => e.type === 'usage').map(e => e.api),
    ['decisions']
  );
  assert.deepEqual(state.done, []);
});

test('開始条件を満たした作業だけを優先順、同点では到着順に配送し、待機を加算します', () => {
  const jobs = [
    ['A1', 'Advisor'],
    ['T2', 'Worker'],
    ['T3', 'Worker'],
    ['Q1', 'Reviewer'],
    ['T5', 'Verifier']
  ].map(([id, role]) =>
    createTask({
      id,
      name: id,
      agent: id,
      role,
      quality: 2,
      cap: 'cap.produce',
      input: 0,
      output: 0,
      files: [],
      optionalFiles: [],
      deps: id === 'T5' ? ['Q1'] : []
    })
  );
  const dispatch = dispatchPolicy('tree', ['delegation', 'fanOutIn']);
  const s = createRun(plan(), 'dispatch', 0);
  s.plan.tasks = jobs;
  s.plan.formation.dispatch = dispatch;
  route(s, {seq: 1});
  assert.deepEqual(
    priorityQueue(s).map(item => item.task),
    ['Q1', 'T2', 'T3', 'A1']
  );
  assert.equal(expectValue(take(s, jobs[3]).queue).priority, taxonomy.dispatch.priority.review);
  s.done.push('Q1');
  s.results.Q1 = 'result-1';
  const finish: DispatchEvent = {seq: 2};
  route(s, finish);
  assert.ok(finish.sent);
  assert.equal(finish.sent.length, 1);
  assert.equal(finish.sent[0].to, 'T5');
  const replay = structuredClone(s);
  const again: DispatchEvent = {seq: 3};
  route(replay, again);
  assert.equal(again.sent, undefined);
  assert.ok(replay.dispatch);
  expectValue(replay.dispatch.ready.find(item => item.task === 'A1')).wait = 100;
  assert.equal(priorityQueue(replay)[0].task, 'A1');
  assert.equal(priorityQueue(replay)[0].priority, 99);
  replay.plan.formation.dispatch.sync = 'serial';
  assert.deepEqual(
    readyBatch(replay).map(t => t.id),
    ['A1']
  );
  replay.running = ['T3'];
  assert.deepEqual(readyBatch(replay), []);
  replay.dispatch.mail[0].from = 'intruder';
  assert.throws(() => take(replay, jobs[4]), /送受信/);
  s.iteration++;
  route(s, {seq: 4});
  assert.notEqual(take(s, jobs[4]).inputs[0].message, finish.sent[0].id);
});

test('原稿だけで確認できる担当は、分析担当の応答を待たずに実際にモデルを呼び出します', async t => {
  const title = '交流会のお知らせ',
    summary = 'ご参加をお待ちしています。',
    sections = [{heading: '受付', body: '午前に開始します。'}];
  const {provider} = await fakeProvider(undefined, {
    T1: {
      title,
      summary,
      points: ['受付は午前です。'],
      criteria: ['開始時間を明記します。'],
      fleet: {role: 'UserReviewer', topic: 'none', reason: '初めての参加者が迷わないかを確かめます。'}
    },
    T2: {sections},
    T3: {points: ['開始時間を確認しました。']},
    T4: {title, summary, sections}
  });
  const r = setup(t, provider);
  const gate = Promise.withResolvers<void>(),
    complete = provider.complete.bind(provider);
  provider.complete = async request => {
    if (request.task === 'T3') await beforeTimeout(gate.promise);
    if (request.task === 'U1') {
      await delay(10);
      gate.resolve();
    }
    return complete(request);
  };
  const s = await r.wait(
    r.start({...options, mission: '地域交流会の参加案内文を作成してください。スマホでの読みやすさも確認してください。'})
  );
  const {events} = r.read(s.id);
  const at = (task: string, type: string) =>
    events.find(e => e.type === type && e.task === task && (type !== 'model_call' || e.purpose === 'generation'))?.seq;
  assert.equal(s.status, 'completed');
  assert.ok(expectValue(at('T2', 'finish')) < expectValue(at('U1', 'model_call')));
  assert.ok(expectValue(at('U1', 'model_call')) < expectValue(at('T3', 'finish')));
  assert.ok(expectValue(at('T3', 'finish')) < expectValue(at('U2', 'start')));
  assert.ok(expectValue(at('U2', 'finish')) < expectValue(at('T4', 'start')));
  assert.ok(
    expectValue(
      events.find(e => e.type === 'role_joined' && expectValue(e.review).request.role === 'UserReviewer')?.review?.fit
    ).recommended
  );
  assert.ok(events.every(e => e.total + e.reserved <= s.plan.config.budget));
  assert.equal(s.reserved, 0);
  assert.notEqual(s.batches.U1, s.batches.T3);
  const trace = fleetCheck(r.db, s.id);
  assert.ok(trace);
  assert.deepEqual(trace.issues, []);
  const group = concurrentGroups(trace.batches).find(g => g.calls.some(c => c.task === 'U1'));
  assert.ok(group);
  assert.ok(group.batches.includes(s.batches.T3) && group.batches.includes(s.batches.U1));
  assert.ok(group.peak >= 2 && group.parallelMs > 0);
  assert.deepEqual(
    trace.dispatches.map(d => [d.task, d.priority]),
    events.filter(e => e.type === 'start').map(e => [e.task, expectValue(e.queue).priority])
  );
  const modified = structuredClone(events);
  expectValue(modified.find(e => e.type === 'start')?.queue).priority = 99;
  assert.match(coordination(s.plan, modified).issues[0].reason, /キュー/);
});

test('通知は許可された相手の生成前だけに届き、独立案や階層型に流れません', async t => {
  for (const [strategy, kind] of [
    ['swarm', 'peer'],
    ['hybrid', 'peer'],
    ['team', 'team'],
    ['society', 'topic'],
    ['hierarchical', null],
    ['independent', null],
    ['federated', null]
  ] as const) {
    const gate = Promise.withResolvers<void>();
    const {provider, chats} = await fakeProvider(undefined, {}, async body => {
      if (JSON.parse(body.input).work === '受入試験の設計') await beforeTimeout(gate.promise);
      return decisionResponse();
    });
    const r = setup(t, provider);
    const record = r.record.bind(r);
    r.record = (s, type, ...rest) => {
      record(s, type, ...rest);
      if (type === 'finish' && s.done.includes('T2')) gate.resolve();
    };
    const s = await r.wait(r.start({...options, strategy, allowJoins: false}));
    assert.ok(strategy != null);
    assert.equal(s.status, 'completed', strategy);
    const {events} = r.read(s.id);
    const sent = events.flatMap(e => e.sent ?? []).filter(m => m.optional);
    const target = chats.find(row => row.task === 'T3');
    assert.ok(target);
    assert.equal(target.prompt.includes('並行作業の参考情報'), !!kind, strategy);
    assert.equal(sent.length, kind ? 1 : 0, strategy);
    if (kind) {
      const msg = sent[0];
      assert.equal(msg.kind, kind);
      assert.equal(msg.to, 'cases');
      const receipt = events.find(e => e.type === 'model_call' && e.task === 'T3' && e.purpose === 'generation');
      assert.ok(receipt?.received);
      assert.ok(receipt.received.some(m => m.message === msg.id && m.kind === kind));
      const notice = target.prompt.split('\n').find(line => line.startsWith('並行作業の参考情報'));
      assert.ok(notice != null);
      assert.deepEqual(JSON.parse(notice.slice(notice.indexOf('{'))).facts, {
        name: 'result.html',
        bytes: Buffer.byteLength(counter.T2.content)
      });
      assert.doesNotMatch(target.prompt, /<!doctype|document\.|localStorage\./);
      assert.doesNotMatch(JSON.stringify(sent), /来場者数/);
      const delivered = expectValue(fleetCheck(r.db, s.id)).messages.find(m => m.optional);
      assert.ok(delivered);
      assert.equal(delivered.recipient, receipt.seq);
      assert.ok(delivered.source <= delivered.sent && delivered.sent < delivered.recipient);
      const modified = structuredClone(events);
      expectValue(modified.flatMap(e => e.sent ?? []).find(m => m.optional)).to = 'lead';
      assert.match(coordination(s.plan, modified).issues[0].reason, /送信先/);
    }
    assert.deepEqual(coordination(s.plan, events).issues, []);
    assert.ok(events.every(e => e.total + e.reserved <= s.plan.config.budget));
  }
});

test('統合時に判明した情報不足も Manager が評価し、承認後は一度だけ調査を追加します', async t => {
  const {provider, searches, chats} = await fakeProvider(undefined, {T4: {guide: '項目を追加できます。', fleet: fit}});
  const r = setup(t, provider);
  const s = await r.wait(r.start({...options, budget: 2000000}));
  assert.equal(s.status, 'paused');
  assert.ok(s.fleetAssessment);
  assert.equal(s.fleetAssessment.task, 'T4');
  assert.ok(s.done.includes('T4'));
  assert.equal(searches.length, 0);
  const q = resumeReview(r, s);
  assert.ok(q?.manager);
  assert.equal(q.manager.event_id, s.fleetAssessment.event_id);
  r.control(s.id, 'resume', '', 'fleet', q);
  const finished = await r.wait(s.id);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.rev, 2);
  assert.equal(searches.length, 1);
  assert.equal(chats.filter(c => c.task === 'T4').length, 2);
  assert.deepEqual(expectValue(fleetCheck(r.db, s.id)).issues, []);
});

test('追加調査により再設計の予算が不足する場合は元の編成のまま検索せずに完了します', async t => {
  const {provider, searches} = await fakeProvider(undefined, {T1: {...design, fleet: fit}});
  const r = setup(t, provider);
  const s = await r.wait(r.start({...options, budget: 250000}));
  const {events} = r.read(s.id);
  const skipped = events.find(e => e.type === 'join_declined' && expectValue(e.review).request.role === 'Researcher');
  assert.ok(skipped?.review?.required != null && skipped?.review?.remaining != null);
  assert.ok(skipped.review.required > skipped.review.remaining);
  assert.equal(s.status, 'completed');
  assert.equal(s.searchLimit, 0);
  assert.equal(searches.length, 0);
  assert.equal(s.rev, 1);
  assert.ok(s.cost <= s.plan.config.budget);
});

test('CLI の実行 ID だけで再見積もりを確認し、鍵なしで実行や別のセッションを変更しません', async t => {
  const {provider} = await fakeProvider(undefined, {T1: {...design, fleet: fit}});
  const dir = mkdtempDisposableSync(join(tmpdir(), 'friday-resume-'));
  const r = new Runtime({
    dir: join(dir.path, '.friday/cli'),
    provider,
    metrics: join(dir.path, '.friday/observations.sqlite')
  });
  t.after(() => {
    r.close();
    dir.remove();
  });
  const s = await r.wait(r.start(options));
  const q = resumeReview(r, s);
  const other = 'other-session';
  r.db
    .prepare('INSERT INTO runs(id,state) VALUES(?,?)')
    .run(other, JSON.stringify({...s, id: other, status: 'running'}));
  const original = r.read(s.id);
  const output = execFileSync(process.execPath, [resolve('src/cli/cli.ts'), 'resume', s.id], {
    env: {},
    cwd: dir.path,
    encoding: 'utf8'
  });
  assert.ok(q);
  assert.ok(
    output.includes('task mission:resume -- ' + s.id + ' --approve-search=' + [q.seq, q.estimate, q.reserve].join('-'))
  );
  assert.ok(output.includes('task mission:resume -- ' + s.id + ' --skip-search'));
  assert.deepEqual(r.read(s.id), original);
  assert.equal(r.state(other).status, 'running');
});

for (const approve of [true, false])
  test(
    'Manager の調査提案を' + (approve ? '承認した版だけ検索に使用します' : '見送っても元の予算・編成で完了します'),
    async t => {
      const {provider, searches, chats} = await fakeProvider(undefined, {T1: {...design, fleet: fit}});
      const r = setup(t, provider);
      const id = r.start(options);
      const s = await r.wait(id);
      assert.equal(s.status, 'paused');
      assert.deepEqual(s.done, ['T1']);
      assert.equal(s.searchLimit, 0);
      assert.equal(searches.length, 0);
      assert.equal(s.reserved, 0);
      const quote = resumeReview(r, s);
      assert.ok(quote?.manager);
      assert.equal(quote.manager.topic, fit.topic);
      assert.equal(quote.additional, 1);
      assert.ok(quote.reserve <= quote.remaining);
      assert.throws(() => r.control(id, 'resume'), /確認/);
      for (const patch of [{reserve: 0}, {seq: 0}, {manager: {...quote.manager, event_id: 'wrong'}}])
        assert.throws(() => r.control(id, 'resume', '', 'fleet', {...quote, ...patch}), /確認/);
      assert.equal(searches.length, 0);
      r.control(id, approve ? 'resume' : 'declineResearch', '', 'fleet', quote);
      const end = await r.wait(id);
      assert.equal(end.status, 'completed');
      assert.equal(end.plan.config.mission, options.mission);
      assert.equal(end.plan.config.budget, options.budget);
      assert.equal(end.searchUsed, Number(approve));
      assert.equal(end.searchLimit, Number(approve));
      assert.equal(searches.length, Number(approve));
      assert.equal(end.reserved, 0);
      assert.ok(end.cost < options.budget);
      const managers = chats.filter(c => c.task === 'T1');
      assert.equal(managers.length, approve ? 2 : 1);
      assert.ok(managers[0].schema.required.includes('fleet'));
      assert.match(managers[0].prompt, /命題の達成条件と現編成.*fleet/);
      if (approve) {
        assert.doesNotMatch(searches[0].input, /不足しています/);
        assert.match(searches[0].input, /制約と反証/);
        assert.match(managers[1].prompt, /テスト資料の知見/);
        assert.ok(!managers[1].schema.properties.fleet.properties.role.enum.includes('Researcher'));
      }
      assert.deepEqual(expectValue(fleetCheck(r.db, id)).issues, []);
    }
  );

test('単一・途中参加なし・検索禁止・登録外の観点では Manager の提案で検索を増やせません', async t => {
  for (const changes of [
    {strategy: 'single'},
    {allowJoins: false},
    {mission: options.mission + 'Web 検索は禁止です。'},
    {}
  ]) {
    const {provider, searches, chats} = await fakeProvider(undefined, {
      T1: {...design, fleet: {...fit, topic: 'untrusted.example'}}
    });
    const r = setup(t, provider);
    const s = await r.wait(r.start({...options, ...changes}));
    assert.equal(s.status, 'completed');
    assert.equal(s.searchLimit, 0);
    assert.equal(searches.length, 0);
    const schema = expectValue(chats.find(c => c.task === 'T1')).schema.properties.fleet;
    if (changes.strategy || changes.allowJoins === false) assert.equal(schema, undefined);
    else if (changes.mission) assert.ok(!schema.properties.role.enum.includes('Researcher'));
    assert.ok(
      !r.read(s.id).events.some(e => e.type === 'fleet_assessment' && expectValue(e.fit).role === 'Researcher')
    );
  }
});
