import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import {Runtime} from '../../src/runtime/runtime.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const mission = 'Which package weighs less after its wrapping is removed?';
const summary = 'Compare net weights.';
const title = 'Packages';
const point = 'The mass of the first wrapper is unknown.';
const advice = 'The missing wrapper mass could reverse the ordering.';
const draft = 'Trial-A';
const section = (body: string) => ({heading: 'Result', body});

async function compare(t: TestContext, strategy: string, flow: string, finding: string) {
  const delegation = {flow, production: 'Describe the result.', analysis: 'Check both possibilities.'};
  const {provider, chats, searches} = await fakeProvider(undefined, {
    T1: {title, summary, points: [point], criteria: ['Distinguish net and gross.'], delegation},
    T2: {sections: [section(draft)]},
    T3: {points: [finding, 'Private second finding.']},
    Q1: {note: advice},
    T4: {title, summary, sections: [section('Insufficient information.')], lead: 'discussion'}
  });
  const runtime = new Runtime({dir: ':memory:', provider});
  t.after(() => runtime.close());
  const state = await runtime.wait(
    runtime.start({
      mission,
      strategy,
      budget: 1_500_000,
      iterations: 1,
      searchTopic: 'public packaging guide'
    })
  );
  assert.equal(state.status, 'completed');
  assert.equal(state.reserved, 0);
  assert.equal(searches.length, 1);
  assert.ok(!searches[0].input.includes(mission));
  const answer = JSON.parse(runtime.textFiles(state.id, state.rev, state.iteration)['answer.json']);
  assert.ok(!('finalAnswer' in answer));
  const prompt = (id: string) => expectValue(chats.find(c => c.task === id)).prompt;
  return {prompt, chats};
}

test('査読には原稿や所見を渡さず、同じ件数でも冒頭の表記の違いと参照順を区別します', async t => {
  for (const [flow, finding] of [
    ['independent', draft],
    ['draftFirst', 'Trial-a'],
    ['analysisFirst', 'Trial+A']
  ]) {
    const {prompt} = await compare(t, 'hierarchical', flow, finding);
    const review = prompt('Q1');
    const row = expectValue(review.split('\n').find(line => line.startsWith('実装から抽出した確認結果 ')));
    assert.ok(Buffer.byteLength('\n' + row) <= 512);
    assert.deepEqual(JSON.parse(row.slice('実装から抽出した確認結果 '.length)), {
      sections: 1,
      points: 2,
      table: false,
      sameOpeningText: finding === draft,
      priorPlanned: flow !== 'independent'
    });
    assert.ok(review.includes(point));
    for (const value of [draft, finding, 'Private second finding.', 'テスト資料の知見', 'https://example.com/source'])
      assert.ok(!review.includes(value));
    assert.match(review, /表記.*正誤/);
    assert.match(review, /独立.*照合/);
    assert.ok(prompt('T4').includes(advice));
    assert.equal(prompt('T3').includes(draft), flow === 'draftFirst');
    assert.equal(prompt('T2').includes('Private second finding.'), flow === 'analysisFirst');
  }
});

test('両編成で根拠と成立条件を引き継ぎ、分析と統合で結論を検討します', async t => {
  for (const strategy of ['single', 'hierarchical']) {
    const {prompt, chats} = await compare(t, strategy, 'independent', 'Undetermined');
    assert.match(prompt('T1'), /成立条件.*未確認/);
    assert.match(prompt('T3'), /独立.*検算/);
    assert.match(prompt('T4'), /原稿と所見.*根拠.*照合/);
    for (const id of ['T2', 'T3', 'T4']) assert.ok(prompt(id).includes(point));
    for (const id of ['T2', 'T3']) assert.doesNotMatch(prompt(id), /テスト資料の知見|https:\/\/example\.com\/source/);
    assert.ok(prompt('T4').includes('テスト資料の知見'));
    assert.equal(
      chats.some(c => c.task === 'Q1'),
      strategy !== 'single'
    );
    assert.ok(chats.filter(c => c.task !== 'Q1').every(c => !c.prompt.includes('sameOpeningText')));
  }
});
