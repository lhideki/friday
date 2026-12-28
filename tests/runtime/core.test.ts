import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {TestContext} from 'node:test';
import test from 'node:test';
import type {RuntimeOptions} from '../../src/contracts/index.ts';
import {conceptId, taxonomy} from '../../src/fleet/taxonomy.ts';
import {loadProvider} from '../../src/models/provider.ts';
import {parseDecision} from '../../src/models/response.ts';
import {validate} from '../../src/planning/assignments.ts';
import {plan} from '../../src/planning/planner.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {project} from '../../web/fleet/observatory.ts';
import {counter} from '../fixtures/artifact-fixture.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const runner = async () => [{name: '確認', ok: true, target: 'T3'}];
function fixture(t: TestContext, options: RuntimeOptions = {}) {
  const r = new Runtime({dir: ':memory:', runner, ...options});
  t.after(() => r.close());
  return r;
}

test('語彙・別名と最小権限で担当を決める', () => {
  assert.equal(conceptId(' ファイル 作成'), conceptId('成果物の作成'));
  assert.equal(conceptId('ファイル作成'), 'cap.author');
  const registry = structuredClone(taxonomy.agents);
  registry.front = {...registry.author, skills: ['ファイル 作成']};
  delete registry.author;
  const p = plan({mission: 'Todoアプリを作成'}, registry);
  assert.deepEqual(
    p.tasks.map(t => t.agent),
    ['lead', 'front', 'cases', 'lead', 'test']
  );
  assert.equal(p.resolved, 'hierarchical');
  assert.deepEqual(p.issues, []);
  assert.deepEqual(p.tasks[3].deps, ['T2', 'T3']);
  registry.cases.skills = ['cap.produce'];
  assert.ok(plan({}, registry).issues.some(s => s.includes('T3 必要能力')));
});

test('Auto は同一分野でも作業スコープと協調条件で組織を変える', () => {
  const small = plan({mission: '既存のタスク管理アプリに優先度の絞り込みだけを追加'});
  assert.deepEqual(
    small.tasks.slice(1, 3).map(t => t.agent),
    ['author', 'cases']
  );
  assert.deepEqual(
    small.tasks.slice(1, 3).map(t => t.deps),
    [['T1'], ['T1']]
  );
  assert.ok(!small.formation.protocols.includes('sequential'));
  assert.ok(small.features.operations?.includes('filter'));
  for (const [mission, expected] of [
    ['タスク管理アプリの試作を相互評価', 'swarm'],
    ['独立した複数チームのタスク管理', 'federated']
  ]) {
    const p = plan({mission});
    assert.equal(p.resolved, expected);
    assert.deepEqual(p.issues, []);
    assert.ok(p.graph.length);
    assert.equal(p.tasks.length, 5);
    assert.deepEqual(plan({mission, strategy: 'hierarchical'}).issues, []);
  }
  assert.ok(plan({mission: '調査と比較'}).issues.length);
  assert.throws(() => plan({seconds: -1}));
  assert.throws(() => plan({model: 'not-registered'}));
});

test('依存の循環・権限外書込・競合を拒否', () => {
  const {tasks} = plan();
  tasks[0].deps = ['T4'];
  tasks[2].files.push('store.js');
  tasks[1].files.push('store.js', '../.env');
  const issues = validate(tasks).join(' ');
  for (const key of ['依存関係', '権限', '競合']) assert.ok(issues.includes(key));
});

test('構成で担当を変えても権限と検査は共通で、市場型では入札と入札管理を別個体に分けます', () => {
  const expected = plan().tasks.map(t => [t.id, t.cap, t.files]);
  for (const strategy of Object.keys(taxonomy.structures)) {
    const p = plan({strategy, budget: 1000000});
    assert.deepEqual(p.issues, [], strategy);
    assert.deepEqual(
      p.tasks.map(t => [t.id, t.cap, t.files]),
      expected
    );
    for (const t of p.tasks) if (t.duty) assert.ok(taxonomy.structures[strategy].roles.includes(t.duty));
    if (strategy === 'market') {
      const lead = p.tasks.find(t => t.duty === 'Bidder'),
        merge = p.tasks.find(t => t.duty === 'Auctioneer');
      assert.ok(lead && merge);
      assert.notEqual(lead.instance, merge.instance);
      merge.instance = lead.instance;
      assert.match(validate(p.tasks).join(' '), /兼務/);
    }
    p.tasks[1].files.push('../.env');
    assert.match(validate(p.tasks).join(' '), /権限/);
    assert.ok(plan({strategy, mission: '管理アプリを作成して外部と同期してください。'}).issues.length, strategy);
  }
});

test('単一・共通・役割別の選択と費用上限', async t => {
  const r = fixture(t);
  assert.ok(plan().estimate < plan({mode: 'uniform'}).estimate);
  const p = plan({mode: 'single'});
  assert.equal(new Set(p.tasks.slice(0, 4).map(t => t.agent)).size, 1);
  const id = r.start({budget: 1});
  assert.equal(r.state(id).status, 'blocked');
  assert.equal(r.state(id).cost, 0);
  assert.equal(r.read(id).events.length, 1);
  assert.match(r.preview({mission: 'タスク管理 sk-test-secret'}).config.mission, /REDACTED/);
});

test('失敗担当だけ再委譲、並列合流、イベント再送と再集計', async t => {
  let count = 0;
  const r = fixture(t, {runner: async () => [{ok: ++count > 1, target: 'T3', name: '保存'}]});
  const id = r.start();
  const s = await r.wait(id);
  const all = r.read(id).events;
  assert.equal(s.status, 'completed');
  const start = all.filter(e => e.type === 'start');
  assert.deepEqual(
    start.map(e => e.task),
    ['T1', 'T2', 'T3', 'Q1', 'T4', 'T5', 'T3', 'Q1', 'T4', 'T5']
  );
  assert.equal(start[1].batch, start[2].batch);
  assert.ok(all.findIndex(e => e.type === 'finish' && e.task === 'T2') > all.indexOf(start[2]));
  const deduped = new Map([...all, ...r.read(id, 4).events].map(e => [e.event_id, e]));
  assert.equal(deduped.size, s.seq);
  assert.equal(
    [...deduped.values()].reduce((n, e) => n + (e.cost || 0), 0),
    s.cost
  );
  assert.equal(r.read(id, s.seq).events.length, 0);
  assert.notEqual(
    JSON.parse(r.textFiles(id, 1, 1)['tests.json'])[0].ok,
    JSON.parse(r.textFiles(id, 1, 2)['tests.json'])[0].ok
  );
  assert.throws(() => r.db.prepare('INSERT INTO events VALUES(?,?,?)').run(id, 1, '{}'));
});

test('反復上限と予約予算で安全に停止', async t => {
  const r = fixture(t, {runner: async () => [{ok: false, name: '保存', target: 'T3'}]});
  for (const options of [{iterations: 1}, {budget: plan().estimate}]) {
    const s = await r.wait(r.start(options));
    assert.equal(s.status, 'limit');
    assert.equal(s.cost, plan().estimate);
  }
});

test('停止、指示の改版、SQLite の再オープン、権限外への変更拒否', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'friday-test-'));
  const first = new Runtime({dir, runner, pace: 5});
  const id = first.start({fault: false});
  first.control(id, 'pause');
  assert.equal((await first.wait(id)).status, 'paused');
  first.control(id, 'steer', '優先度に緊急を追加し、並べ替えに対応', 'author');
  first.close();
  const r = fixture(t, {dir});
  r.control(id, 'resume');
  const s = await r.wait(id);
  assert.equal(s.rev, 2);
  assert.equal(s.status, 'completed');
  assert.doesNotMatch(r.textFiles(id, 1, 1)['spec.json'], /緊急/);
  assert.deepEqual(s.plan.features.operations, ['sort']);
  assert.ok(expectValue(s.plan.tasks.find(t => t.agent === 'author')).instructions.some(text => text.includes('緊急')));
  const another = r.start();
  r.control(another, 'steer', '複数端末から同期');
  assert.equal((await r.wait(another)).status, 'blocked');
  assert.equal(r.files(another, 2, 1)['result.html'], undefined);
});

test('中止後の新規処理を拒否し予算超過を防ぐ', async t => {
  const r = fixture(t, {pace: 30});
  const id = r.start();
  r.control(id, 'cancel');
  assert.equal((await r.wait(id)).status, 'cancelled');
  assert.throws(() => r.control(id, 'resume'));
  assert.equal(expectValue(r.read(id).events.at(-1)).type, 'cancel');
  assert.equal(r.state(id).cost, 0);
});

test('設計に旧形式の変更フラグや編成と権限を混入できません', () => {
  assert.throws(() => parseDecision('T2', JSON.stringify({heading: '<script>', theme: 'forest', order: []})));
  assert.throws(() => parseDecision('T3', '{"persist":["id","title","extra"]}'));
  const required = {compact: false, urgent: true, priorityFilter: false};
  assert.throws(() => parseDecision('T1', JSON.stringify(required)));
  const design = parseDecision('T1', JSON.stringify(counter.T1));
  assert.ok('requirements' in design);
  assert.deepEqual(design.requirements, counter.T1.requirements);
  for (const structure of Object.keys(taxonomy.structures))
    assert.throws(() => parseDecision('T1', JSON.stringify({...counter.T1, structure, extra: 'ignore'})));
});

test('OpenAI の応答が不正でもモックへ切り替えず、キーを履歴に残しません', async t => {
  const provider = await loadProvider(
    () => 'not-a-key',
    async url => {
      assert.equal(url, 'https://api.openai.com/v1/models');
      return Response.json({data: [{id: 'gpt-6.2-sol'}]});
    }
  );
  provider.complete = async () => ({text: 'invalid json', input: 10, output: 4});
  const r = fixture(t, {provider});
  const s = await r.wait(r.start({live: true}));
  assert.equal(s.status, 'failed');
  assert.ok(s.observation && s.briefing);
  assert.equal(s.observation.stop, 'stalled');
  assert.equal(s.iteration, s.briefing.budgetPolicy.repairPatience + 1);
  assert.equal(s.cost, (10 * 2 + 4 * 10) * s.iteration);
  assert.equal(s.reserved, 0);
  assert.equal(r.read(s.id).events.filter(e => e.type === 'invalid').length, s.iteration);
  assert.doesNotMatch(JSON.stringify(r.read(s.id)), /not-a-key/);
});

test('経過時間上限で予約解除し、後続を起動しない', async t => {
  const r = fixture(t, {pace: 1200});
  const s = await r.wait(r.start({seconds: 1}));
  assert.equal(s.status, 'limit');
  assert.equal(s.cost + s.reserved, 0);
  assert.equal(r.read(s.id).events.filter(e => e.type === 'start').length, 1);
});

test('差し戻し後の合流が最新の保存処理と初回の成果物の作成を参照する', async t => {
  let attempt = 0;
  const r = fixture(t, {runner: async () => [{target: 'T3', name: '保存', ok: ++attempt > 1}]});
  const s = await r.wait(r.start());
  const {events} = r.read(s.id);
  const inputs = expectValue(events.findLast(e => e.type === 'start' && e.task === 'T4')).inputs;
  assert.ok(inputs);
  const from = inputs.map(x => events.find(e => e.event_id === x.event_id));
  assert.deepEqual(
    from.map(e => [expectValue(e).task, expectValue(e).iteration]),
    [
      ['T2', 1],
      ['T3', 2],
      ['Q1', 2]
    ]
  );
});

test('実モデルの予算を一括予約し、使用量不明時は再送を保留', async t => {
  const provider = await loadProvider(
    () => 'fixture',
    async () => Response.json({data: [{id: 'gpt-6.2-sol'}]})
  );
  let calls = 0;
  provider.complete = async () => {
    calls++;
    throw Error('do not log provider details');
  };
  const r = fixture(t, {provider});
  const minimum = plan({fault: false}, taxonomy.agents, provider.catalog).estimate;
  const capped = await r.wait(r.start({live: true, budget: minimum}));
  assert.equal(capped.status, 'limit');
  assert.equal(calls, 0);
  const failed = await r.wait(r.start({live: true}));
  assert.equal(calls, 1);
  assert.equal(failed.status, 'failed');
  assert.ok(failed.reserved > 0);
  assert.doesNotMatch(JSON.stringify(r.read(failed.id)), /do not log/);
});

// Snapshot the committed records while a job is running, before either
// cancellation or settlement can write another event to the source.
function checkpoint(t: TestContext, source: Runtime) {
  const dir = mkdtempSync(join(tmpdir(), 'friday-recovery-'));
  source.db.prepare('VACUUM INTO ?').run(join(dir, 'runs.sqlite'));
  const r = new Runtime({dir, provider: source.provider, runner});
  t.after(() => {
    r.close();
    rmSync(dir, {recursive: true, force: true});
  });
  return r;
}

test('中断点の復元後は稼働中の表示を解除し、明示的に再開したときだけ作業します', async t => {
  const source = fixture(t);
  const id = source.start({mission: '文章の文字数を調べてください。\n原文：red blue', budget: 0});
  const r = checkpoint(t, source);
  source.control(id, 'cancel');
  await source.wait(id);
  const {state, events} = r.read(id);
  assert.equal(state.status, 'paused');
  assert.equal(expectValue(events.at(-1)).type, 'recovery');
  assert.equal(project(state.plan, events.slice(0, -1)).nodes.lead.phase, 'running');
  const recovered = project(state.plan, events);
  assert.equal(recovered.nodes.lead.phase, 'paused');
  assert.deepEqual(recovered.pool, {});
  assert.equal(r.active.size, 0);
  r.control(id, 'resume');
  assert.throws(() => r.control(id, 'resume'));
  const s = await r.wait(id);
  assert.equal(s.status, 'completed');
  assert.equal(s.cost, 0);
  const resumed = r.read(id).events;
  assert.equal(resumed.filter(e => e.type === 'resume').length, 1);
  assert.equal(resumed.filter(e => e.type === 'finish' && e.task === 'T1').length, 1);
  assert.deepEqual(
    resumed.map(e => e.seq),
    resumed.map((_, i) => i + 1)
  );
});

test('送信後の中断で使用量が不明なときは予約額を保持して再送を拒否します', async t => {
  const {provider} = await fakeProvider();
  const source = fixture(t, {provider});
  let recovered: Runtime | undefined,
    calls = 0;
  provider.complete = async () => {
    calls++;
    recovered = checkpoint(t, source);
    throw Error('応答前に中断');
  };
  const id = source.start({budget: 300000});
  await source.wait(id);
  const r = expectValue(recovered);
  const {state, events} = r.read(id);
  assert.equal(state.status, 'blocked');
  assert.equal(expectValue(events.at(-1)).type, 'recovery');
  assert.match(expectValue(events.at(-1)).text, /再送を保留/);
  assert.equal(state.reserved, expectValue(events.findLast(e => e.type === 'model_call')).cap);
  assert.ok(state.reserved > 0 && state.cost + state.reserved <= state.plan.config.budget);
  assert.throws(() => r.control(id, 'resume'));
  assert.equal(calls, 1);
  assert.equal(r.active.size, 0);
});

test('送信前に中断した担当は未送信の予約と検索枠だけを戻し、明示した再開で1回ずつ実行します', async t => {
  for (const searches of [0, 2]) {
    const {provider, decisions, chats, searches: requests} = await fakeProvider();
    const source = fixture(t, {provider, pace: 100});
    const mission = searches
      ? 'Researcher 2名で Web 検索して公式資料を調査してください。'
      : '一般的なタスク管理ツールを作成してください。追加の査読は不要です。';
    const id = source.start({mission, strategy: 'hierarchical', budget: 1000000, iterations: 1});
    const before = source.read(id);
    assert.equal(before.events.at(-1)?.type, 'start');
    assert.ok(before.state.reserved > 0);
    assert.equal(before.state.searchUsed, searches);
    const r = checkpoint(t, source);
    source.control(id, 'cancel');
    await source.wait(id);
    const recovered = r.read(id);
    assert.equal(recovered.state.status, 'paused');
    assert.deepEqual(recovered.state.inflight, []);
    assert.equal(recovered.state.reserved, 0);
    assert.equal(recovered.state.searchUsed, 0);
    assert.equal(recovered.state.searchLimit, searches);
    assert.equal(r.active.size, 0);
    assert.deepEqual([decisions.length, chats.length, requests.length], [0, 0, 0]);
    assert.deepEqual(recovered.events.slice(0, -1), before.events);
    r.control(id, 'resume');
    const done = await r.wait(id);
    assert.equal(done.status, 'completed');
    assert.equal(done.searchUsed, searches);
    assert.equal(done.reserved, 0);
    assert.equal(requests.length, searches);
    assert.equal(decisions.length, searches || 4);
    assert.equal(chats.length, searches ? 0 : 4);
  }
});

test('並列起動の記録途中でも検索枠を復元し、1件でも判定を送った後は再開しません', async t => {
  const mission = 'Researcher 2名で Web 検索して公式資料を調査してください。';
  const {provider, searches} = await fakeProvider();
  const source = fixture(t, {provider});
  const save = source.record.bind(source);
  const checkpoints = new Map<string, Runtime>();
  t.mock.method(source, 'record', (...args: Parameters<Runtime['record']>) => {
    save(...args);
    const [, type, , detail] = args;
    if (detail?.task === 'R1' && ['start', 'model_call', 'usage'].includes(type) && !checkpoints.has(type))
      checkpoints.set(type, checkpoint(t, source));
  });
  const id = source.start({mission, strategy: 'hierarchical', budget: 1000000, iterations: 1});
  assert.equal((await source.wait(id)).status, 'completed');
  const first = expectValue(checkpoints.get('start'));
  assert.equal(first.read(id).events.filter(e => e.type === 'start').length, 1);
  assert.equal(first.state(id).searchUsed, 0);
  assert.equal(first.state(id).status, 'paused');
  for (const stage of ['model_call', 'usage']) {
    const r = expectValue(checkpoints.get(stage));
    const {state, events} = r.read(id);
    assert.equal(state.status, 'blocked');
    assert.equal(state.reserved, stage === 'usage' ? 0 : events.at(-2)?.cap);
    assert.equal(state.cost, stage === 'usage' ? 10 : 0);
    assert.throws(() => r.control(id, 'resume'));
  }
  assert.equal(searches.length, 2);
  first.control(id, 'resume');
  assert.equal((await first.wait(id)).status, 'completed');
  assert.equal(searches.length, 4);
});
