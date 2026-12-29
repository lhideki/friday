import assert from 'node:assert/strict';
import test from 'node:test';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {openAIModels} from '../../src/models/catalog.ts';
import {requestsFor} from '../../src/models/request.ts';
import {plan} from '../../src/planning/planner.ts';
import {parseWorkflow} from '../../src/workflows/workflow-schema.ts';
import {prepareWriting} from '../../src/workflows/writing.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {textChecks} from '../../src/tools/verification/text.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const catalog = {live: true, source: 'fixture', models: openAIModels};
const mission = 'Which of these colors appears first alphabetically, violet or blue?';
const sections = [
  {heading: 'Choice', body: 'Blue'},
  {heading: 'Reason', body: 'B comes before V.'}
];
const summary = 'The alternatives were compared alphabetically.';
const replies = (lead: string) => ({
  T1: {title: 'Order', summary, points: ['Sort by letter.'], criteria: ['Give the first color.']},
  T2: {sections},
  T3: {points: ['The letters differ.']},
  T4: {title: 'Order', summary, sections, lead}
});

test('短く答えられる質問では両編成が最初の節を回答として明示し、要約と区別します', async t => {
  for (const strategy of ['single', 'hierarchical']) {
    const {provider, chats, searches} = await fakeProvider(undefined, replies('answer'));
    const r = new Runtime({dir: ':memory:', provider});
    t.after(() => r.close());
    const state = await r.wait(r.start({mission, strategy, budget: 1_500_000, fault: false}));
    assert.equal(state.status, 'completed');
    const files = r.textFiles(state.id, state.rev, state.iteration);
    const a = JSON.parse(files['answer.json']);
    assert.equal(a.finalAnswer, sections[0].body);
    assert.equal(a.finalAnswer, a.sections[0].body);
    assert.equal(a.summary, summary);
    assert.equal('lead' in a, false);
    assert.match(files['answer.md'], /Blue/);
    assert.equal(searches.length, 0);
    const last = expectValue(chats.find(c => c.task === 'T4'));
    assert.deepEqual(last.schema.properties.lead.enum, ['answer', 'discussion']);
    assert.ok(last.schema.required.includes('lead'));
    assert.match(last.prompt, /質問の言語/);
    assert.ok(chats.filter(c => ['T1', 'T2', 'T3'].includes(c.task)).every(c => !c.schema.properties.lead));
    const mismatch = {...files, 'answer.json': JSON.stringify({...a, finalAnswer: summary})};
    assert.ok(textChecks(mismatch, mission, [], state.plan.delivery).some(check => !check.ok && check.target === 'T4'));
  }
});

test('説明全体が回答になるときには、先頭の節を単独の答えとして扱いません', async t => {
  const {provider} = await fakeProvider(undefined, replies('discussion'));
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const state = await r.wait(
    r.start({mission: 'How does alphabetical sorting work?', strategy: 'single', budget: 1_500_000, fault: false})
  );
  assert.equal(state.status, 'completed');
  const a = JSON.parse(r.textFiles(state.id, state.rev, state.iteration)['answer.json']);
  assert.ok(!('lead' in a) && !('finalAnswer' in a));
});

test('ファイル、件数、文書作成や他の出力契約を変更しません', () => {
  for (const question of [
    'What is a meter? Return as JSON.',
    'Which 3 examples should I show?',
    '会議の案内文を書いてください。',
    '次の文章を英訳してください。\n青い鳥です。'
  ]) {
    const p = plan({mission: question, strategy: 'single', budget: 1_500_000}, taxonomy.agents, catalog);
    const task = expectValue(p.tasks.find(t => t.id === 'T4'));
    const call = expectValue(requestsFor(task, p).generation);
    assert.equal(call.format?.json_schema.schema.properties.lead, undefined, question);
    assert.doesNotMatch(call.prompt ?? '', /lead を/, question);
  }
});

test('未承認の回答指定や非表示の回答本文を拒否し、既存の形式は引き続き読み取ります', () => {
  const {lead, ...article} = replies('answer').T4;
  assert.deepEqual(parseWorkflow('general', 'T4', article), article);
  assert.throws(() => parseWorkflow('general', 'T4', {...article, lead}));
  assert.throws(() => parseWorkflow('general', 'T4', article, true));
  assert.throws(() => parseWorkflow('general', 'T4', {...article, lead: 'unknown'}, true));
  assert.throws(() => parseWorkflow('general', 'T4', {...article, lead, finalAnswer: 'hidden'}, true));
  assert.throws(() => parseWorkflow('analysis', 'T4', {...article, lead}, true));
  assert.throws(() => parseWorkflow('general', 'T2', {sections, lead}, true));
});

test('見出しや改行の調整後も回答の表記を保持します', () => {
  const p = plan({mission, strategy: 'single', budget: 1_500_000}, taxonomy.agents, catalog);
  const t = expectValue(p.tasks.find(t => t.id === 'T4'));
  const body = 'Dark slate blue, royal blue, light slate gray, floral white';
  const article = {
    title: 'Colors',
    summary,
    sections: [
      {heading: 'Palette', body},
      {heading: 'Details', body}
    ],
    finalAnswer: body
  };
  const files = prepareWriting(
    {...t, adjustments: ['reading', 'headings']},
    p,
    {'answer.json': JSON.stringify(article)},
    [],
    {},
    undefined,
    false
  );
  const adjusted = JSON.parse(files['answer.json']);
  assert.equal(adjusted.finalAnswer, body);
  assert.equal(adjusted.sections[0].body, body);
  assert.notEqual(adjusted.sections[0].heading, article.sections[0].heading);
  assert.notEqual(adjusted.sections[1].body, body);
});
