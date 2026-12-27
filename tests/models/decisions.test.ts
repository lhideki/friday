import assert from 'node:assert/strict';
import type {TestContext} from 'node:test';
import test from 'node:test';
import {auditBatch, auditEstimate} from '../../src/agents/audit.ts';
import type {MissionInput, Quote} from '../../src/contracts/index.ts';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {loadProvider} from '../../src/models/provider.ts';
import {requestsFor} from '../../src/models/request.ts';
import {savedOptions} from '../../src/planning/scope.ts';
import {markdown} from '../../src/reporting/report-export.ts';
import {askReport} from '../../src/reporting/report-questions.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {createRun} from '../../src/runtime/state.ts';
import {reserveShell} from '../../src/tools/shell/sdk.ts';
import {project} from '../../web/fleet/observatory.ts';
import {counter} from '../fixtures/artifact-fixture.ts';
import {expectValue} from '../fixtures/assertions.ts';
import type {Assess} from '../fixtures/research-fixture.ts';
import {
  decisionResponse,
  fakeProvider,
  requestBody,
  type ChatRequest,
  type DecisionRequest
} from '../fixtures/research-fixture.ts';

const mission = '一般的なタスク管理ツールを作成してください。追加の査読は不要です。';
const options = {mission};
const runner = async () => ['T2', 'T3'].map(target => ({ok: true, name: '仕様の確認', target}));
async function setup(t: TestContext, assess?: Assess) {
  const mock = await fakeProvider(undefined, {}, assess);
  const r = new Runtime({dir: ':memory:', runner, provider: mock.provider});
  t.after(() => r.close());
  const run = async (config?: MissionInput) => r.read((await r.wait(r.start({...options, ...config}))).id);
  return {...mock, r, run};
}

test('キーで選べる場合だけ /v1/decisions に判定を送り、モデル一覧の再取得で変更を反映します', async t => {
  const model = 'gpt-5.4-mini',
    luna = 'gpt-6-luna';
  const calls: [string, string][] = [];
  let allowed = false;
  const provider = await loadProvider(
    () => 'fixture-decision',
    async (url, init) => {
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer fixture-decision');
      assert.equal(init.redirect, 'error');
      if (url === 'https://api.openai.com/v1/models')
        return Response.json({data: (allowed ? [model, luna] : [model]).map(id => ({id}))});
      assert.equal(init.method, 'POST');
      const body = requestBody<DecisionRequest | ChatRequest>(init);
      calls.push([url, body.model]);
      if (url === 'https://api.openai.com/v1/decisions') {
        assert.ok('questions' in body && allowed);
        assert.equal(body.model, luna);
        assert.equal(body.questions[0].type, 'choice');
        assert.deepEqual(
          body.questions[0].choices.map(c => c.value),
          ['standard', 'attention']
        );
        assert.ok(!Object.hasOwn(body, 'reasoning_effort'));
        return Response.json(decisionResponse('attention'));
      }
      assert.equal(url, 'https://api.openai.com/v1/chat/completions');
      assert.ok('messages' in body);
      assert.equal(body.model, model);
      assert.equal(body.messages[0].content.includes('重点確認'), allowed);
      assert.ok(!Object.hasOwn(body, 'questions'));
      const task = body.response_format.json_schema.name.split('_').at(-1);
      const replies: Record<string, object> = counter;
      const reply = replies[expectValue(task)];
      return Response.json({
        choices: [{message: {content: JSON.stringify(reply)}}],
        usage: {prompt_tokens: 100, completion_tokens: 30}
      });
    }
  );
  const r = new Runtime({provider, runner, dir: ':memory:'});
  t.after(() => r.close());
  for (const enabled of [false, true, false]) {
    allowed = enabled;
    assert.ok(provider.refresh);
    await provider.refresh(true);
    calls.length = 0;
    const input = {mission, model, mode: 'uniform', iterations: 1, dynamicTools: false};
    const p = r.preview(input);
    assert.equal(p.config.decisions, enabled);
    assert.equal(calls.length, 0);
    const state = await r.wait(r.start(input));
    const {events} = r.read(state.id);
    assert.equal(state.status, 'completed', expectValue(events.at(-1)).text);
    assert.equal(calls.filter(([url]) => url.endsWith('/decisions')).length, enabled ? 4 : 0);
    assert.equal(calls.filter(([url]) => url.endsWith('/chat/completions')).length, 4);
    assert.deepEqual(
      calls[0],
      enabled ? ['https://api.openai.com/v1/decisions', luna] : ['https://api.openai.com/v1/chat/completions', model]
    );
    assert.equal(state.reserved, 0);
    assert.doesNotMatch(JSON.stringify(events), /fixture-decision/);
  }
});

test('同じ個体内で判定と生成を順に行い、許可された範囲の effort と重点だけを変更します', async t => {
  const {r, run, chats, decisions, searches} = await setup(t, () => decisionResponse('attention'));
  const attachments = [{name: '画面.md', data: Buffer.from('添付資料専用のメモ').toString('base64')}];
  const p = r.preview({...options, attachments});
  const lead = p.tasks[0];
  assert.ok(lead.models?.decision && lead.models?.generation);
  assert.equal(lead.models.decision.model, 'gpt-6-luna');
  assert.equal(lead.models.decision.effort, null);
  assert.equal(lead.models.generation.model, 'gpt-5.4-mini');
  assert.equal(lead.models.generation.effort, 'high');
  assert.equal(chats.length + decisions.length + searches.length, 0);
  const {state: s, events} = await run({attachments});
  assert.equal(s.status, 'completed');
  assert.equal(chats.length, 4);
  assert.equal(decisions.length, 4);
  assert.equal(searches.length, 0);
  for (const body of decisions) {
    assert.deepEqual(Object.keys(body).sort(), ['input', 'model', 'questions']);
    assert.equal(JSON.parse(body.input).mission, mission);
    assert.equal(body.questions.length, 1);
    assert.equal(body.questions[0].type, 'choice');
    assert.deepEqual(
      body.questions[0].choices.map(c => c.value),
      ['standard', 'attention']
    );
    assert.doesNotMatch(JSON.stringify(body), /添付資料専用|画面.md|image_url|file_data/);
  }
  assert.match(chats[0].prompt, /添付資料専用/);
  assert.match(chats[0].prompt, /重点確認.*要件の矛盾/);
  assert.equal(chats[0].effort, 'high');
  assert.ok(chats.every(c => c.limit === ({T1: 6000, T2: 8200, T3: 3100, T4: 3200}[c.task] ?? 1300)));
  assert.equal(expectValue(chats.find(c => c.task === 'T3')).effort, 'low');
  for (const task of p.tasks.filter(t => t.quality)) {
    const start = events.find(e => e.task === task.id && e.type === 'start');
    const route = start?.calls?.find(c => c.purpose === 'generation')?.shellAllowance ? 'responses' : 'chat';
    const calls = events.filter(e => e.task === task.id && e.type === 'model_call');
    assert.deepEqual(
      calls.map(c => [c.instance, c.system, c.api]),
      [
        [task.instance, 'system1', 'decisions'],
        [task.instance, 'system2', route]
      ]
    );
    assert.equal(calls[0].batch, calls[1].batch);
    const usage = events.filter(e => e.task === task.id && e.type === 'usage');
    assert.ok(calls[0].seq < usage[0].seq && usage[0].seq < calls[1].seq && calls[1].seq < usage[1].seq);
    assert.ok(start?.calls);
    assert.equal(
      start.calls.reduce((n, c) => n + c.ceiling, 0),
      start.cap
    );
    assert.equal(
      start.calls.reduce((n, c) => n + c.expected, 0),
      task.cost
    );
    assert.equal(usage[0].cost, 10);
    assert.ok(usage[0].assessment);
    assert.equal(usage[0].assessment.apply, true);
    // Another task in the batch can settle between these two calls.
    for (const e of usage) {
      const before = events.findLast(other => other.seq < e.seq && other.report);
      assert.ok(e.report && before?.report && task.models);
      assert.ok(e.purpose === 'decision' || e.purpose === 'generation');
      assert.equal(
        e.report.manager.remainingEstimate,
        before.report.manager.remainingEstimate - expectValue(task.models[e.purpose]).expected
      );
    }
  }
  assert.equal(s.reserved, 0);
  assert.ok(events.every(e => e.total + e.reserved <= s.plan.config.budget && e.reserved >= 0));
  assert.ok(s.byApi && s.report);
  assert.deepEqual(s.byApi.decisions, {count: 4, input: 400, output: 0, cost: 40});
  assert.equal((s.byApi.chat?.cost ?? 0) + s.byApi.responses.cost + s.byApi.decisions.cost, s.cost);
  const ask = (question: string, target?: string) => askReport(r.db, s.id, {at: s.seq, question, target});
  const count = ask('Decisions API は何回使い、いくらかかりましたか？');
  assert.deepEqual(count.consulted, []);
  assert.match(count.answer, /4 回、400 入力トークン、推計費用は \$0\.000040/);
  const detail = ask('System 1 のモデルと重点確認の回数は？');
  assert.deepEqual(detail.consulted, ['Manager']);
  assert.match(detail.answer, /Decisions API\(gpt-6-luna\).*重点確認.*4 回/);
  const local = ask('System 1 のモデルと費用は？', 'agent:cases');
  assert.match(local.answer, /Decisions API\(gpt-6-luna\).*1 回.*0\.000010/);
  assert.equal(chats.length + decisions.length, 8);
  assert.equal(
    Object.values(s.spending).reduce((a, b) => a + b, 0),
    s.cost
  );
  assert.equal(
    events.filter(e => e.type === 'usage').reduce((n, e) => n + expectValue(e.cost), 0),
    s.cost
  );
  assert.deepEqual(s.report.observer.byApi, s.byApi);
  assert.match(markdown(s.report), /判定 \| Decisions API \| 4 \| 400 \| \$0\.000040/);
  assert.equal(r.observations.history(p.catalog).length, 8);
  const card = project(s.plan, events).nodes.lead;
  assert.equal(card.calls.length, 1);
  assert.ok(
    card.calls[0].decision?.usage?.assessment &&
      card.calls[0].generation &&
      card.calls[0].decision?.usage?.cost != null &&
      card.calls[0].usage?.cost != null
  );
  assert.equal(card.calls[0].decision.usage.assessment.confidence, 0.94);
  assert.equal(card.calls[0].generation.effort, 'high');
  assert.equal(card.cost, card.calls[0].decision.usage.cost + card.calls[0].usage.cost);
  assert.doesNotMatch(JSON.stringify(events), /添付資料専用のメモ|probabilities|Bearer/);
});

test('判定の使用量・金額・モデルを生成と混同した見積もりを Observer が拒否します', async t => {
  const {run} = await setup(t);
  const {events} = await run();
  const plan = events[0].definition;
  assert.ok(plan);
  const s = {...createRun(plan, 'audit', 0), briefing: plan.observer};
  const quote = expectValue(events.find(e => e.estimate)?.estimate);
  const lead = plan.tasks[0];
  const request = requestsFor(lead, plan, undefined, []);
  reserveShell(lead, plan, request, quote.work[0].calls.find(c => c.purpose === 'generation')?.shellAllowance);
  const jobs = [{t: lead, request, cap: request.ceiling}];
  assert.equal(auditBatch(s, jobs, quote).stop, null);
  assert.equal(auditEstimate(s, quote, [lead]).decision, 'approve');
  for (const edit of [
    c => c.reverse(),
    c => c.splice(0, 1),
    c => (c[0].model = 'other'),
    c => (c[0].effort = 'none'),
    c => {
      c[0].expected++;
      c[1].expected--;
    },
    c => c[1].ceiling++,
    c => (c[0].api = 'chat'),
    c => (c[1].api = 'chat')
  ] satisfies ((calls: Quote[]) => void)[]) {
    const altered = structuredClone(quote);
    assert.ok(altered);
    edit(altered.work[0].calls);
    assert.equal(auditEstimate(s, altered, [lead]).decision, 'invalid');
    assert.equal(auditBatch(s, jobs, altered).stop, 'strategy');
  }
});

test('検索担当も判定を併用します。検索権限と検索料金は Responses の1回に限ります', async t => {
  const {run, searches, decisions, chats} = await setup(t, () => decisionResponse('attention'));
  const {state: s, events} = await run({mission: '公式資料で最新の仕様を確認してください。'});
  assert.equal(s.status, 'completed');
  assert.equal(decisions.length, 1);
  assert.equal(searches.length, 1);
  assert.equal(s.searchUsed, 1);
  assert.equal(chats.length, 0);
  assert.equal(searches[0].reasoning.effort, 'medium');
  assert.deepEqual(
    events.filter(e => e.type === 'usage').map(e => [e.api, e.toolCost]),
    [
      ['decisions', 0],
      ['responses', 10000]
    ]
  );
});

test('生成の固定と共通モデルの指定を保ち、どの構成でも生成の前に Decisions API を使います', async t => {
  const {run, r, decisions, chats} = await setup(t);
  const model = 'gpt-5.4-mini';
  for (const strategy of Object.keys(taxonomy.structures))
    for (const mode of ['fleet', 'uniform']) {
      const p = r.preview({mission, strategy, model, mode});
      assert.deepEqual(p.issues, [], strategy);
      assert.ok(
        p.tasks
          .filter(t => t.quality)
          .every(t => t.model === model && expectValue(t.models?.decision).model === 'gpt-6-luna')
      );
      assert.ok(p.tasks.filter(t => !t.quality).every(t => !t.models?.decision));
    }
  assert.equal(decisions.length + chats.length, 0);
  for (const config of [{mode: 'uniform'}, {mode: 'single'}, {model}, {strategy: 'market', model}]) {
    const {state: s, events} = await run(config);
    assert.equal(s.status, 'completed');
    assert.ok(s.byApi);
    assert.equal(s.byApi.decisions.count, 4);
    assert.equal((s.byApi.chat?.count ?? 0) + s.byApi.responses.count, 4);
    assert.ok(s.plan.tasks.filter(t => t.quality).every(t => t.model === model));
    assert.equal(s.cost, (s.byApi.chat?.cost ?? 0) + s.byApi.responses.cost + s.byApi.decisions.cost);
    assert.ok(events.every(e => e.total + e.reserved <= s.plan.config.budget));
  }
  assert.equal(decisions.length, 16);
  assert.ok(decisions.every(d => d.model === 'gpt-6-luna' && !('reasoning_effort' in d)));
  assert.ok(chats.every(c => c.model === model));
});

test('従来の生成のみの承認を引き継ぐ場合や、利用できる判定モデルがないキーでは判定しません', async t => {
  const {run, decisions} = await setup(t);
  for (const config of [{mode: 'uniform'}, {mode: 'single'}, {model: 'gpt-5.4-mini', mode: 'fleet'}]) {
    const {state: s} = await run(savedOptions(config));
    assert.equal(s.status, 'completed');
    assert.ok(s.plan.tasks.every(t => !t.models?.decision));
  }
  assert.equal(decisions.length, 0);
  const provider = await loadProvider(
    () => 'fake',
    async url => {
      assert.ok(url.endsWith('/models'));
      return Response.json({data: [{id: 'gpt-5.4-mini'}]});
    }
  );
  const r = new Runtime({dir: ':memory:', runner, provider});
  t.after(() => r.close());
  assert.ok(r.preview(options).tasks.every(t => !t.models?.decision));
  assert.ok(provider.decide);
  await assert.rejects(provider.decide({model: 'gpt-6-luna', body: {model: 'gpt-6-luna', input: '', questions: []}}));
});

test('判定の確信度不足・応答不備では使用量を精算して基本設定を維持します', async t => {
  for (const [answer, status] of [
    [decisionResponse('attention', 0.6), 'ok'],
    [decisionResponse('unexpected'), 'invalid']
  ]) {
    const {run, chats} = await setup(t, () => answer);
    const {state: s, events} = await run();
    assert.equal(s.status, 'completed');
    assert.ok(s.byApi);
    assert.equal(s.byApi.decisions.cost, 40);
    assert.equal(chats[0].effort, 'high');
    assert.ok(chats.every(c => !c.prompt.includes('重点確認')));
    assert.ok(
      events
        .filter(e => e.assessment)
        .every(e => expectValue(e.assessment).status === status && !expectValue(e.assessment).apply)
    );
    assert.ok(!events.some(e => e.type === 'effort_change'));
  }
});

test('権限・エンドポイントの明示的な拒否後は、その実行中の判定を見送ります', async t => {
  for (const status of [403, 404]) {
    const {run, r, chats, decisions} = await setup(t, () => new Response('private', {status}));
    const {state: s, events} = await run();
    assert.equal(s.status, 'completed');
    assert.equal(decisions.length, 1);
    assert.equal(chats.length, 4);
    assert.equal(s.reserved, 0);
    assert.ok(s.byApi);
    assert.equal(s.cost, (s.byApi.chat?.cost ?? 0) + s.byApi.responses.cost);
    assert.equal(s.byApi.decisions, undefined);
    assert.equal(events.filter(e => e.type === 'decision_skipped').length, 4);
    const reply = askReport(r.db, s.id, {at: s.seq, question: 'Decisions API を使いましたか？'});
    assert.ok(reply.answer.includes('HTTP ' + status));
    assert.match(reply.answer, /見送り/);
    assert.doesNotMatch(JSON.stringify(events), /private/);
  }
});

test('判定自体の拒否と、使用量不明の通信障害を区別し、生成へ進みません', async t => {
  for (const outcome of ['refused', 'timeout', 'incomplete']) {
    const {run, chats} = await setup(t, () => {
      if (outcome === 'timeout') throw Error('timeout');
      if (outcome === 'incomplete') return {answers: []};
      return {...decisionResponse(), answers: [{type: 'refusal', refusal: 'private answer'}]};
    });
    const {state: s, events} = await run();
    const first = events.find(e => e.type === 'start');
    assert.equal(s.status, 'failed');
    assert.equal(chats.length, 0);
    assert.equal(s.reserved, outcome === 'refused' ? 0 : expectValue(first?.calls)[0].ceiling);
    assert.equal(s.cost, outcome === 'refused' ? 10 : 0);
    assert.ok(s.report);
    assert.equal(
      s.report.doubts.some(d => d.includes('未精算')),
      outcome !== 'refused'
    );
    assert.doesNotMatch(JSON.stringify(events), /private answer/);
  }
});

test('判定途中の中止では未送信の生成分だけを解放します', async t => {
  const {promise, resolve} = Promise.withResolvers<void>();
  const {r, chats} = await setup(
    t,
    (_, init) =>
      new Promise((_, reject) => {
        resolve();
        assert.ok(init.signal);
        init.signal.addEventListener('abort', () => reject(expectValue(init.signal).reason), {once: true});
      })
  );
  const id = r.start(options);
  await promise;
  r.control(id, 'cancel');
  const s = await r.wait(id);
  const {events} = r.read(id);
  assert.equal(s.status, 'cancelled');
  assert.equal(chats.length, 0);
  assert.equal(s.cost, 0);
  assert.equal(s.reserved, expectValue(events.find(e => e.type === 'start')?.calls)[0].ceiling);
  assert.ok(s.report);
  assert.ok(s.report.doubts.some(d => d.includes('未精算')));
});
