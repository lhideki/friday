import assert from 'node:assert/strict';
import test from 'node:test';
import config from '../../config/openai.json' with {type: 'json'};
import type {Plan} from '../../src/contracts/index.ts';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {openAIModels, readOpenAICatalog} from '../../src/models/catalog.ts';
import {readRecoveryEffort} from '../../src/models/agent-models.ts';
import {selectEffort} from '../../src/models/effort.ts';
import {loadProvider} from '../../src/models/provider.ts';
import {requestFor} from '../../src/models/request.ts';
import {plan} from '../../src/planning/planner.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {effortView} from '../../web/fleet/model-details.ts';
import {project} from '../../web/fleet/observatory.ts';
import {counter} from '../fixtures/artifact-fixture.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider, generationReply, generationRequest} from '../fixtures/research-fixture.ts';

const check = (ok: boolean) => [{name: '優先度を保持', target: 'T3', ok}];
const mission = 'Web 検索してタスク管理アプリを作成';
const data = (p: Plan) => p.tasks.find(t => t.id === 'T3');
const listing = (id: string) => Response.json({data: [{id}]});

test('OpenAI のモデル設定は共通値を継承し、単価、参照先、推論量の誤りを事前に知らせます', () => {
  const edited = (fields: object) =>
    readOpenAICatalog({
      ...config,
      models: [{...config.models[0], ...fields}]
    });
  const model = edited({context: 300000}).models[0];
  assert.equal(model.context, 300000);
  assert.equal(model.outputLimit, config.defaults.outputLimit);
  assert.equal(model.effort, config.defaults.effort);
  assert.throws(() => edited({profile: 'unknown'}), /openai.json.*profile.*unknown/);
  assert.throws(() => edited({effort: 'high', profile: 'focused'}), /openai.json.*effort.*上限/);
  assert.throws(() => edited({effort: 'typo'}), /openai.json.*effort/);
  assert.throws(() => edited({outputLimit: 9999999}), /openai.json.*outputLimit/);
  assert.throws(() => edited({input: -1}), /openai.json.*input/);
  assert.throws(() => edited({output: '3'}), /openai.json.*output/);
  assert.throws(() => edited({decisons: true}), /openai.json.*decisons/);
  assert.throws(
    () => readOpenAICatalog({...config, models: [...config.models, config.models[0]]}),
    /openai.json.*重複/
  );
});

test('対応範囲内で通常作業、調査結果の統合、個別指示を区別する', () => {
  assert.deepEqual(
    plan().tasks.map(t => t.effort),
    ['low', 'none', 'none', 'none', undefined]
  );
  const p = plan({
    mission,
    instructions: [
      {target: 'researcher-1', message: '一次資料を照合'},
      {target: 'author', message: '表示を整理'}
    ]
  });
  assert.deepEqual(
    p.tasks.map(t => t.effort),
    ['medium', 'medium', 'low', 'none', 'none', undefined]
  );
  for (const model of openAIModels) {
    const task = data(p);
    assert.ok(task);
    const first = selectEffort(task, model);
    assert.equal(first.effort, model.effort);
    assert.ok(model.efforts);
    assert.ok(model.efforts.includes(expectValue(selectEffort(task, model, first).effort)));
    assert.equal(selectEffort(task, model, {effort: 'medium'}).effort, 'medium');
  }
  assert.equal(
    expectValue(data(plan({}, taxonomy.agents, {source: 'fixture', models: [expectValue(openAIModels.at(-1))]})))
      .system,
    'system2'
  );
});

test('復旧の提案は実際のモデルと推論量が一致する場合に限定し、予算による抑制や段階を越えません', () => {
  const base = expectValue(plan().tasks.find(t => t.id === 'T2'));
  const model = expectValue(openAIModels.find(m => m.efforts?.includes('none') && m.tools && m.structured));
  const catalog = {source: 'fixture', models: [model]};
  const task = {...base, model: model.id, system: 'system2', effort: 'low', models: undefined};
  const call = {model: model.id, effort: 'low'};
  assert.equal(readRecoveryEffort(task, catalog, call), 'medium');
  assert.equal(readRecoveryEffort({...task, system: 'system1'}, catalog, call), undefined);
  assert.equal(readRecoveryEffort(task, catalog, {...call, system: 'system1'}), undefined);
  assert.equal(readRecoveryEffort({...task, effort: 'none'}, catalog, {...call, effort: 'none'}), 'low');
  assert.equal(readRecoveryEffort({...task, effort: 'medium'}, catalog, {...call, effort: 'medium'}), undefined);
  assert.equal(readRecoveryEffort({...task, effortLimited: true}, catalog, call), undefined);
  assert.equal(readRecoveryEffort(task, catalog, {...call, model: 'other'}), undefined);
  assert.equal(readRecoveryEffort(task, catalog, {...call, effort: 'none'}), undefined);
  for (const modelChange of [
    {tools: false},
    {decisionOnly: true},
    {systems: ['system1']},
    {structured: false},
    {efforts: ['medium']},
    {efforts: ['low', 'high']},
    {efforts: undefined}
  ]) {
    assert.equal(readRecoveryEffort(task, {...catalog, models: [{...model, ...modelChange}]}, call), undefined);
  }
  assert.equal(
    readRecoveryEffort(
      {...task, effort: 'none'},
      {...catalog, models: [{...model, efforts: ['none', 'medium']}]},
      {...call, effort: 'none'}
    ),
    undefined
  );
  assert.equal(task.effort, 'low');
});

test('同一モデルの不合格作業だけを段階的に変更し、各時点の履歴、見積もり、使用量を復元', async t => {
  let round = 0;
  const r = new Runtime({dir: ':memory:', runner: async () => check(++round === 4)});
  t.after(() => r.close());
  const state = await r.wait(r.start({budget: 100000, iterations: 5}));
  const {events} = r.read(state.id);
  const changes = events.filter(e => e.type === 'effort_change');
  assert.equal(state.status, 'completed');
  assert.deepEqual(
    changes.map(e => [e.task, e.instance, e.previousEffort, e.effort]),
    [
      ['T3', 'cases', 'none', 'low'],
      ['T3', 'cases', 'low', 'medium']
    ]
  );
  assert.deepEqual(
    events.filter(e => e.type === 'start' && e.task === 'T3').map(e => e.effort),
    ['none', 'low', 'medium', 'medium']
  );
  assert.ok(events.filter(e => e.type === 'start' && e.task === 'T4').every(e => e.effort === 'none'));
  assert.ok(!events.some(e => e.type === 'model_change'));
  const frame = (seq: number) => project(state.plan, events.slice(0, seq));
  for (const change of changes) {
    const previous = frame(change.seq - 1).nodes.data;
    assert.ok(previous.task);
    assert.equal(previous.task.effort, change.previousEffort);
    const current = frame(change.seq).nodes.data;
    assert.equal(effortView(current).state, '予定');
    assert.ok(current.task);
    assert.equal(current.task.effort, change.effort);
    assert.equal(current.calls.length, change.iteration - 1);
    const first = events.find(e => e.seq > change.seq && e.type === 'start' && e.task === change.task);
    assert.ok(first);
    assert.equal(effortView(frame(first.seq).nodes.data).state, '予定');
    const sent = events.find(
      e => e.seq > first.seq && e.type === 'model_call' && e.purpose === 'generation' && e.task === change.task
    );
    const active = frame(expectValue(sent).seq).nodes.data;
    assert.equal(effortView(active).state, '指定済み');
    assert.equal(expectValue(active.calls.at(-1)).usage, undefined);
    assert.equal(expectValue(active.calls.at(-1)).start.effort, change.effort);
    assert.ok(change.issues);
    assert.ok(change.issues.includes('優先度を保持'));
    const observation = events.findLast(e => e.type === 'observation' && e.seq < change.seq);
    assert.ok(observation?.advice);
    assert.equal(observation.advice.work[0].effort, change.effort);
    assert.ok(observation.advice.remaining >= observation.advice.required);
  }
  const final = frame(events.length).nodes.data;
  assert.equal(
    final.calls.reduce((sum, call) => sum + expectValue(call.usage?.cost) + expectValue(call.decision?.usage?.cost), 0),
    final.cost
  );
  assert.equal(final.calls.length, 4);
});

test('予算が1マイクロドルでも不足すれば effort の変更・呼び出しを行わない', async t => {
  const p = plan();
  const r = new Runtime({dir: ':memory:', runner: async () => check(false)});
  t.after(() => r.close());
  const s = await r.wait(r.start({budget: p.estimate + expectValue(data(p)).cost + p.tasks[3].cost - 1}));
  assert.ok(s.observation);
  assert.equal(s.observation.stop, 'budget');
  assert.equal(s.observation.shortfall, 1);
  assert.equal(expectValue(data(s.plan)).effort, 'none');
  assert.ok(!r.read(s.id).events.some(e => e.type === 'effort_change'));
});

test('Chat と Responses の指定値を検証し、推論トークンを二重計上せず実績を分離', async t => {
  const model = 'gpt-6.1-terra';
  const lead = 'gpt-6.2-sol';
  const models: string[] = [];
  const sent: [string, string | undefined, number][] = [];
  const provider = await loadProvider(
    () => 'fake',
    async (url, init) => {
      if (url.endsWith('/models')) return Response.json({data: [{id: model}, {id: lead}]});
      models.push(generationRequest(init).model);
      const {task: id, effort, limit} = generationRequest(init);
      sent.push([id, effort, limit]);
      const results: Record<string, object> = {
        ...counter,
        A1: {note: '優先度を保存してください'},
        Q1: {note: '技術査読です。'},
        U1: {note: '利用者視点の所見です。'},
        U2: {note: '保存に関する所見です。'},
        U3: {note: '狭い画面の評価です。'}
      };
      return generationReply(url, results[id], 100, 40, 0, 10);
    }
  );
  // Only Terra is eligible for coding in this fixture. Keep the same worker across repairs.
  provider.catalog.models = provider.catalog.models.map(m =>
    m.id === lead ? {...m, skills: m.skills?.filter(s => s !== 'coding')} : m
  );
  let round = 0;
  const r = new Runtime({dir: ':memory:', provider, runner: async () => check(++round === 3)});
  t.after(() => r.close());
  const s = await r.wait(r.start({budget: 1e6}));
  assert.equal(s.status, 'completed');
  assert.deepEqual(
    sent.filter(([id]) => id === 'T3'),
    [
      ['T3', 'none', 3100],
      ['T3', 'low', 3100],
      ['T3', 'medium', 3100]
    ]
  );
  assert.equal(s.output, sent.length * 40);
  assert.equal(
    s.cost,
    models.reduce((n, id) => n + (id === model ? 100 + 40 * 5 : 100 * 2 + 40 * 10), 0)
  );
  const usage = r.read(s.id).events.filter(e => e.type === 'usage');
  assert.ok(usage.every(e => e.reasoningTokens === 10));
  const stats = r.observations.history(provider.catalog).filter(h => h.agent === 'cases');
  assert.deepEqual(stats.map(h => h.effort).sort(), ['low', 'medium', 'none']);
  assert.ok(stats.every(h => h.count === 1 && h.passed === Number(h.effort === 'medium')));
  assert.ok(provider.complete);
  await assert.rejects(provider.complete({model, effort: 'max'}), /推論量/);
  const {provider: research, searches} = await fakeProvider();
  const p = plan(
    {mission, instructions: [{target: 'researcher-1', message: '比較もしてください'}]},
    taxonomy.agents,
    research.catalog
  );
  await research.complete(requestFor(p.tasks[0], p));
  assert.deepEqual(searches[0].reasoning, {effort: 'medium'});
  assert.equal(searches[0].max_output_tokens, 1800);
  assert.equal(searches[0].max_tool_calls, 1);
});

test('OpenAI のカタログ外のモデルと未対応の推論量を送信前に拒否します', async () => {
  const model = 'gpt-6.2-sol';
  const provider = await loadProvider(
    () => 'mock',
    async url => {
      assert.ok(url.endsWith('/models'));
      return listing(model);
    }
  );
  const complete = expectValue(provider.complete);
  await assert.rejects(complete({model: 'custom', task: 'T1'}), /生成に使用できない/);
  for (const effort of ['none', 'invalid']) await assert.rejects(complete({model, task: 'T1', effort}), /推論量/);
  await assert.rejects(complete({model, task: 'T1', system: 'system1'}), /生成に使用できない/);
});
