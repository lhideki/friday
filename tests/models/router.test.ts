import assert from 'node:assert/strict';
import {syntheticModels} from '../fixtures/synthetic-models.ts';
import test, {type TestContext} from 'node:test';
import {routerQuote} from '../../src/agents/router.ts';
import type {MissionInput} from '../../src/contracts/index.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {project} from '../../web/fleet/observatory.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {decisionResponse, fakeProvider, type Assess} from '../fixtures/research-fixture.ts';

const mission = '来場者を数えるカウンターアプリを作成してください。追加の査読は不要です。';
const routing =
  (choice: string, confidence = 0.95): Assess =>
  body => {
    const result = decisionResponse();
    if (body.questions[0].name === 'routing') Object.assign(result.answers[0], {name: 'routing', choice, confidence});
    return result;
  };

async function setup(t: TestContext, assess: Assess, options: MissionInput = {}) {
  syntheticModels(t, 'premium', 'basic', 'other');
  const {provider, chats, decisions} = await fakeProvider(undefined, {}, assess);
  // "premium" initially matches each requested effort. "basic" is
  // cheaper but uses a different effort. The third lacks the required skill.
  provider.catalog.models = [
    {id: 'premium', quality: 3, input: 4, output: 8, efforts: ['none', 'low', 'medium']},
    {id: 'basic', quality: 3, input: 3, output: 6, efforts: ['medium']},
    {id: 'other', quality: 1, input: 0, output: 0, skills: ['other']},
    {...expectValue(provider.catalog.models.find(m => m.decisions)), decisionOnly: true}
  ];
  const runtime = new Runtime({
    dir: ':memory:',
    provider,
    runner: async () => [{name: '保存試験', target: 'T3', ok: true}],
    inspectUser: async () => []
  });
  t.after(() => runtime.close());
  const config = {mission, iterations: 1, budget: 750000, languageRoles: true, ...options};
  const plan = runtime.preview(config);
  const s = await runtime.wait(runtime.start(config));
  const {events} = runtime.read(s.id);
  return {chats, decisions, s, plan, events};
}

test('Router は入力が収まる判定モデルを選び、再編成時は承認された候補に限定します', async () => {
  const {provider} = await fakeProvider();
  const eligible = expectValue(provider.catalog.models.find(m => m.decisions));
  const small = {...eligible, id: 'short', context: 64, input: 0};
  const catalog = {...provider.catalog, models: [small, eligible]};
  const approved = expectValue(routerQuote(catalog, mission));
  assert.equal(approved.calls[0].model, eligible.id);
  assert.equal(routerQuote({...catalog, models: [{...eligible, id: 'different'}]}, mission, [approved]), undefined);
  assert.equal(routerQuote({...catalog, discovery: {checkedAt: 1, error: 'offline'}}, mission), undefined);
});

test('Router は先に System 1 で判断し、権限と品質を満たす安価な候補だけに変更します', async t => {
  const {s, decisions, plan, events} = await setup(t, routing('economy'));
  const initial = plan.tasks.filter(t => t.quality);
  assert.ok(initial.length && initial.every(t => t.model === 'premium'));
  assert.equal(s.status, 'completed');
  assert.equal(s.officerNotes?.Router.priority, 'economy');
  assert.ok(s.plan.tasks.filter(t => t.quality).every(t => t.model === 'basic'));
  assert.ok(s.plan.estimate < plan.estimate);
  assert.equal(s.plan.config.budget, plan.config.budget);
  assert.deepEqual(
    s.plan.tasks.map(t => [t.role, t.instance, t.cap, t.deps, t.files]),
    plan.tasks.map(t => [t.role, t.instance, t.cap, t.deps, t.files])
  );
  const first = expectValue(events.find(e => e.type === 'model_call'));
  assert.equal(first.task, 'ROUTER');
  assert.equal(first.api, 'decisions');
  assert.equal(first.system, 'system1');
  assert.equal(first.effort, null);
  assert.equal(decisions[0].questions[0].name, 'routing');
  assert.equal(events.filter(e => e.type === 'model_call' && e.task === 'ROUTER').length, 1);
  assert.deepEqual(
    decisions[0].questions[0].choices.map(c => c.value),
    ['standard', 'economy']
  );
  assert.equal(s.reserved, 0);
  assert.ok(events.every(e => e.total + e.reserved <= plan.config.budget));
  const frame = project(s.plan, events);
  assert.equal(frame.nodes.router.calls[0].decision?.usage?.assessment?.choice, 'economy');
  assert.ok(frame.nodes.router.cost > 0 && frame.nodes.reviewer.cost > 0);
});

test('Router は個別のモデル指定と低確信・候補外の回答で既定配分を維持します', async t => {
  for (const [choice, confidence, pin] of [
    ['economy', 0.62, ''],
    ['unsupported', 1, ''],
    ['economy', 1, 'premium'],
    ['standard', 1, '']
  ] as const) {
    const {s, plan} = await setup(t, routing(choice, confidence), {model: pin});
    assert.equal(s.status, 'completed');
    assert.deepEqual(
      s.plan.tasks.map(t => t.model),
      plan.tasks.map(t => t.model)
    );
    assert.equal(!!s.officerNotes?.Router.skipped, confidence < 0.7 || choice === 'unsupported');
    assert.equal(s.reserved, 0);
  }
});

test('判定 API の利用拒否を共有して再送せず、判定不可でも Verifier は生成モデルで検査を照合します', async t => {
  for (const enabled of [true, false]) {
    const {s, decisions, chats, events} = await setup(t, () => new Response(null, {status: 403}), {decisions: enabled});
    assert.equal(s.status, 'completed');
    assert.equal(decisions.length, Number(enabled));
    assert.ok(!events.some(e => e.type === 'usage' && e.api === 'decisions'));
    assert.equal(chats.filter(c => c.task === 'VERIFIER').length, 1);
    assert.equal(s.officerNotes?.Verifier.model, 'premium');
    assert.equal(s.reserved, 0);
  }
});

test('Router の通信が途絶え使用量不明なら、予約を残して後続の有料処理を保留します', async t => {
  const {s, chats, decisions, plan} = await setup(t, () => {
    throw Error('lost');
  });
  assert.equal(s.status, 'blocked');
  assert.equal(s.reserved, expectValue(plan.officers?.find(o => o.role === 'Router')).ceiling);
  assert.equal(chats.length, 0);
  assert.equal(decisions.length, 1);
});
