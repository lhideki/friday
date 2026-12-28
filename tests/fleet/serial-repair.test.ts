import assert from 'node:assert/strict';
import test from 'node:test';
import {fleetCheck} from '../../src/cli/fleet-check.ts';
import {validate} from '../../src/planning/assignments.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const phrase = '確認ラベルA';
const draft = '原稿だけの記述です。';
const finding = '検討で得られた注意点です。';
const options = {
  mission: '毎日の習慣のアイデアを3つ提案してください。回答には「' + phrase + '」を必ず明記してください。',
  strategy: 'single',
  model: 'gpt-6.2-sol',
  budget: 5000000,
  seconds: 600,
  iterations: 2,
  allowJoins: false,
  languageRoles: false,
  agentTools: false
};
const sections = [draft, '準備します。', '見直します。'].map((body, i) => ({heading: '案' + (i + 1), body}));
const fixed = sections.map((s, i) => (i ? s : {...s, body: s.body + phrase}));
const replies = {
  T2: {sections: fixed},
  T3: {points: [finding]},
  T4: {title: '回答', summary: '提案の一覧です。', sections: fixed}
};

function design(flow: string) {
  return {
    title: '提案',
    summary: '条件を確認しました。',
    points: ['3項目を示します。'],
    delegation: {flow, production: '提案を作ります。', analysis: '論点を確認します。'}
  };
}

async function repair(flow: string, budget = options.budget) {
  const {provider, chats} = await fakeProvider(undefined, {T1: design(flow), ...replies});
  const complete = provider.complete;
  provider.complete = async req => {
    const result = await complete(req);
    const id = req.task;
    if ((id === 'T2' || id === 'T4') && chats.filter(c => c.task === id).length === 1)
      return {...result, text: JSON.stringify({...replies[id], sections})};
    return result;
  };
  const r = new Runtime({dir: ':memory:', provider, pace: 0});
  try {
    const s = await r.wait(r.start({...options, budget}));
    const {events} = r.read(s.id);
    assert.equal(s.reserved, 0);
    assert.equal(
      s.cost,
      events.filter(e => e.type === 'usage').reduce((sum, e) => sum + (e.cost ?? 0), 0)
    );
    assert.ok(events.every(e => e.total + e.reserved <= budget));
    assert.deepEqual(validate(s.plan.tasks), []);
    assert.deepEqual(fleetCheck(r.db, s.id)?.issues, []);
    const estimate = expectValue(events.find(e => e.type === 'manager_estimate' && e.phase === 'repair'));
    return {s, events, chats, minimum: estimate.total + expectValue(estimate.estimate).ceiling};
  } finally {
    r.close();
  }
}

test('Single の直列実行では、独立した分析を原稿の修正費に含めず、検査までの上限を守ります', async () => {
  const {s, events, chats, minimum} = await repair('independent');
  assert.equal(s.status, 'completed');
  assert.deepEqual(
    chats.map(c => c.task),
    ['T1', 'T2', 'T3', 'T4', 'T2', 'T4']
  );
  const analysis = expectValue(s.plan.tasks.find(t => t.id === 'T3'));
  assert.deepEqual(analysis.after, ['T2']);
  assert.deepEqual(analysis.deps, ['T1']);
  assert.ok(!expectValue(chats.find(c => c.task === 'T3')).prompt.includes(draft));
  assert.ok(chats.filter(c => c.task === 'T4').every(c => c.prompt.includes(finding)));
  const ref = expectValue(events.find(e => e.type === 'finish' && e.task === 'T3')).event_id;
  assert.deepEqual(
    events.filter(e => e.type === 'start' && e.task === 'T4').map(e => e.inputs?.find(i => i.task === 'T3')?.event_id),
    [ref, ref]
  );
  assert.equal(events.filter(e => e.type === 'finish' && e.task === 'T5').length, 2);
  assert.deepEqual(events.find(e => e.type === 'retry')?.affected, ['T2', 'T4', 'T5']);
  assert.equal((await repair('independent', minimum)).s.status, 'completed');
  const below = await repair('independent', minimum - 1);
  assert.equal(below.s.status, 'limit');
  assert.equal(below.chats.length, 4);
});

test('Single でも原稿を読む分析だけは修正後にやり直します', async () => {
  const {s, chats} = await repair('draftFirst');
  assert.equal(s.status, 'completed');
  const readers = chats.filter(c => c.task === 'T3');
  assert.deepEqual(
    readers.map(c => c.prompt.includes(draft)),
    [true, true]
  );
  assert.deepEqual(
    readers.map(c => c.prompt.includes(phrase)),
    [false, true]
  );
  assert.deepEqual(
    (await repair('analysisFirst')).chats.map(c => c.task),
    ['T1', 'T3', 'T2', 'T4', 'T2', 'T4']
  );
});

async function replan(strategy: string, from: string, to: string, target: string) {
  const {provider, chats} = await fakeProvider(undefined, {T1: design(from), ...replies});
  const complete = provider.complete;
  const enter = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let designs = 0;
  provider.complete = async req => {
    const result = await complete(req);
    if (req.task !== 'T1') return result;
    if (designs++) return {...result, text: JSON.stringify(design(to))};
    enter.resolve();
    await release.promise;
    return result;
  };
  const r = new Runtime({dir: ':memory:', provider, pace: 0});
  try {
    const id = r.start({...options, strategy});
    await enter.promise;
    r.control(id, 'pause');
    release.resolve();
    assert.equal((await r.wait(id)).status, 'paused');
    r.control(id, 'steer', '別の角度で検討してください。', target);
    r.control(id, 'resume');
    const s = await r.wait(id);
    assert.equal(s.status, 'completed');
    assert.equal(s.rev, 2);
    assert.equal(s.reserved, 0);
    assert.deepEqual(validate(s.plan.tasks), []);
    assert.deepEqual(fleetCheck(r.db, id)?.issues, []);
    return {s, chats, designs};
  } finally {
    release.resolve();
    r.close();
  }
}

test('停止後の再設計で依存を反転・解除し、旧版の入力や通知設定を引き継ぎません', async () => {
  for (const [strategy, from, to] of [
    ['single', 'draftFirst', 'analysisFirst'],
    ['hierarchical', 'analysisFirst', 'draftFirst'],
    ['swarm', 'draftFirst', 'independent'],
    ['independent', 'analysisFirst', 'draftFirst']
  ]) {
    const {s, chats, designs} = await replan(strategy, from, to, strategy === 'single' ? 'solo' : 'lead');
    assert.equal(designs, 2);
    const flow = strategy === 'independent' ? 'independent' : to;
    assert.equal(s.plan.flow ?? 'independent', flow);
    const t2 = expectValue(s.plan.tasks.find(t => t.id === 'T2'));
    const t3 = expectValue(s.plan.tasks.find(t => t.id === 'T3'));
    assert.deepEqual(t2.needs, flow === 'analysisFirst' ? ['spec.json', 'findings.json'] : ['spec.json']);
    assert.deepEqual(t3.needs, flow === 'draftFirst' ? ['spec.json', 'draft.json'] : ['spec.json']);
    assert.equal(expectValue(chats.find(c => c.task === 'T3')).prompt.includes(draft), flow === 'draftFirst');
    assert.equal(expectValue(chats.find(c => c.task === 'T2')).prompt.includes(finding), flow === 'analysisFirst');
    if (strategy === 'swarm') assert.equal(t3.subscription?.task, 'T2');
  }
});

test('執筆担当だけへの追加指示では再利用した仕様の引き渡し順を保持します', async () => {
  const {s, designs, chats} = await replan('hierarchical', 'analysisFirst', 'draftFirst', 'writer');
  assert.equal(designs, 1);
  assert.equal(s.plan.flow, 'analysisFirst');
  assert.deepEqual(
    chats.map(c => c.task),
    ['T1', 'T3', 'T2', 'T4']
  );
  assert.ok(expectValue(chats.find(c => c.task === 'T2')).prompt.includes(finding));
});
