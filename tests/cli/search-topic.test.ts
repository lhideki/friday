import assert from 'node:assert/strict';
import test from 'node:test';
import {estimateWithLanguage} from '../../src/agents/strategy-advice.ts';
import {parseCommand} from '../../src/cli/options.ts';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {openAIModels} from '../../src/models/catalog.ts';
import {requestsFor} from '../../src/models/request.ts';
import {plan} from '../../src/planning/planner.ts';
import {planKey, reviewConsent} from '../../src/runtime/consultations.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {missionInput} from '../../src/server/input.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const mission = 'What changes the color of the sky? Keep PROJECT_ORANGE out of public searches.';
const searchTopic = 'light atmospheric scattering';
const catalog = {source: 'fixture', live: true, models: openAIModels};
const opts = {mission, searchTopic, budget: 1_500_000, seconds: 300};
const text = 'Visible light';
const reply = {
  T1: {title: 'Air', summary: 'Public research.', points: ['A public source.'], criteria: ['Answer in one sentence.']},
  T2: {sections: [{heading: 'Topic', body: text}]},
  T3: {points: ['A source was provided.']},
  T4: {title: 'Air', summary: 'Public research.', sections: [{heading: 'Topic', body: text}], lead: 'answer'}
};

test('公開検索の指定は CLI の見積もりと実行で明示したときだけ受け付けます', () => {
  for (const command of ['plan', 'mission']) {
    assert.equal(parseCommand([command, mission]).searchTopic, undefined);
    assert.equal(parseCommand([command, '--search-topic=' + searchTopic, mission]).searchTopic, searchTopic);
    assert.throws(() => parseCommand([command, '--search-topic=  ', mission]));
    assert.throws(() => parseCommand([command, '--search-topic=Clouds', '--search-topic=Storms', mission]));
  }
  for (const command of ['demo', 'compare', 'models', 'resume'])
    assert.throws(() => parseCommand([command, '--search-topic=' + searchTopic, mission]));
  assert.ok(!Object.hasOwn(missionInput.parse(opts), 'searchTopic'));
  assert.notEqual(planKey(opts), planKey({mission}));
  assert.notEqual(planKey(opts), planKey({...opts, searchTopic: 'other'}));
  const p = plan(opts, taxonomy.agents, catalog);
  const other = plan({...opts, searchTopic: 'geology'}, taxonomy.agents, catalog);
  assert.notEqual(reviewConsent(p), reviewConsent(other));
  assert.equal(plan({mission}, taxonomy.agents, catalog).searches, 0);
});

test('検索には指定した公開語だけを使い、編成と成果物の要件を変えません', async t => {
  for (const strategy of ['single', 'hierarchical']) {
    const {provider, chats, searches} = await fakeProvider(undefined, reply);
    const r = new Runtime({dir: ':memory:', provider});
    t.after(() => r.close());
    const input = {...opts, strategy, allowJoins: strategy !== 'single', live: true, fault: false, languageRoles: true};
    const p = r.preview(input);
    assert.deepEqual(p.issues, []);
    assert.equal(p.resolved, strategy);
    assert.equal(p.searches, 1);
    assert.equal(p.config.mission, mission);
    assert.equal(p.researchOnly, false);
    const lookup = expectValue(p.tasks.find(t => t.webSearch));
    assert.equal(lookup.primaryRole, strategy === 'single' ? 'Generalist' : 'Researcher');
    const call = expectValue(requestsFor({...lookup, instructions: ['DONT_FORWARD_ME']}, p).generation);
    assert.ok(call.prompt?.includes(searchTopic));
    assert.doesNotMatch(call.prompt ?? '', /PROJECT_ORANGE|DONT_FORWARD_ME/);
    const s = await r.wait(r.start(input));
    assert.equal(s.status, 'completed');
    assert.ok(!s.reserved && s.cost <= opts.budget);
    assert.equal(s.searchUsed, 1);
    assert.equal(searches.length, 1);
    assert.equal(searches[0].max_tool_calls, 1);
    assert.equal(searches[0].parallel_tool_calls, false);
    assert.deepEqual(
      searches[0].tools.map(t => t.type),
      ['web_search']
    );
    assert.doesNotMatch(searches[0].input, /PROJECT_ORANGE/);
    assert.ok(chats.find(c => c.task === 'T1')?.prompt.includes('テスト資料の知見'));
  }
});

test('外部調査の禁止、指定回数の競合、不正な公開語を推論前に止めます', async t => {
  const {provider, searches, chats, decisions} = await fakeProvider(undefined, reply);
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  for (const other of [
    'Do not browse. What is the sky?',
    'Using only the attached file, explain the color of the sky.',
    'No internet access. What is the sky?',
    '参照は提供したテキストだけにしてください。空について説明して。',
    'Use no external sources. What is the sky?',
    'Web検索は不要です。空の色を教えて。',
    'Researcherを2人参加させてWeb検索して説明してください。'
  ]) {
    const p = r.preview({...opts, mission: other});
    assert.ok(p.issues.length > 0, other);
    const s = await r.wait(r.start({...opts, mission: other}));
    assert.equal(s.status, 'blocked', other);
    assert.equal(s.cost, 0);
  }
  for (const bad of [
    '',
    '    ',
    '----',
    'token=redacted',
    'https://example.com',
    'name@example.com',
    'not\na topic',
    'a'.repeat(241)
  ])
    assert.throws(() => r.preview({...opts, searchTopic: bad}));
  assert.deepEqual([searches.length, chats.length, decisions.length], [0, 0, 0]);
});

test('見積もり後に公開語の変更や削除があれば再承認が必要です', async t => {
  const {provider, searches} = await fakeProvider(undefined, reply);
  const runtime = new Runtime({dir: ':memory:', provider});
  t.after(() => runtime.close());
  const input = {...opts, strategy: 'single', allowJoins: false, live: true, fault: false, languageRoles: true};
  const quotation = await estimateWithLanguage(runtime, input);
  assert.ok(quotation.draftId && quotation.estimateId);
  const approved = {...input, draftId: quotation.draftId, estimateId: quotation.estimateId};
  assert.equal(quotation.config.searchTopic, searchTopic);
  assert.equal(quotation.searches, 1);
  for (const change of ['other', undefined]) {
    assert.throws(() => runtime.start({...approved, searchTopic: change}), /推定/);
  }
  assert.equal(searches.length, 0);
  const result = await runtime.wait(runtime.start(approved));
  assert.equal(result.status, 'completed');
  assert.equal(searches.length, 1);
  assert.equal(result.searchUsed, 1);
  assert.equal(result.plan.config.searchTopic, searchTopic);
  assert.equal(result.plan.config.planning?.spent, quotation.config.planning?.spent);
  assert.ok(result.cost <= opts.budget && !result.reserved);
});

test('原文と引用、学術用語中の offline を調査禁止と誤認しません', () => {
  for (const other of [
    'Explain offline reinforcement learning.',
    'Translate this sentence into Japanese.\nSource: We offer offline access to your files.',
    'Translate this sentence into Japanese.\nSource: No internet access.',
    'Explain the term "no internet access".'
  ]) {
    const p = plan({...opts, mission: other}, taxonomy.agents, catalog);
    assert.deepEqual(p.issues, [], other);
    assert.equal(p.searches, 1, other);
  }
  for (const other of [
    'Stay offline. Explain rainbows.',
    'Please work offline and explain rainbows.',
    'Offline only. What is light?'
  ]) {
    const p = plan({...opts, mission: other}, taxonomy.agents, catalog);
    assert.ok(p.issues.length, other);
    assert.equal(p.searches, 0, other);
  }
});

test('検索自体が説明や制作の対象でも、明示した公開語だけで1回の調査を許可できます', () => {
  for (const other of [
    'Explain web search.',
    'Web検索とは何か説明してください。',
    'Web検索の機能を持つアプリの仕様案を作ってください。'
  ]) {
    const implicit = plan({mission: other}, taxonomy.agents, catalog);
    assert.equal(implicit.searches, 0, other);
    const proposed = plan(
      {mission: other, managerResearch: 'example', strategy: 'hierarchical'},
      taxonomy.agents,
      catalog
    );
    assert.equal(proposed.searches, 0, other);
    const p = plan({...opts, mission: other}, taxonomy.agents, catalog);
    assert.deepEqual(p.issues, [], other);
    assert.equal(p.searches, 1, other);
    const forbidden = plan({...opts, mission: other + ' Do not browse.'}, taxonomy.agents, catalog);
    assert.ok(forbidden.issues.length > 0, other);
    assert.equal(forbidden.searches, 0, other);
  }
});
