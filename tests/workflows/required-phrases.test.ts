import assert from 'node:assert/strict';
import test from 'node:test';
import {requiredPhrases} from '../../src/planning/mission.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const phrase = '確認ラベルA';
const mission = '毎日の習慣のアイデアを3つ提案してください。回答には「' + phrase + '」を必ず明記してください。';
const sections = ['記録する。', '準備する。', '見直す。'].map((body, i) => ({heading: '案' + (i + 1), body}));
const final = sections.map((s, i) => (i === 2 ? {...s, body: s.body + phrase} : s));
const replies = {
  T1: {title: '提案', summary: '条件を確認しました。', points: ['3項目を提示します。']},
  T2: {sections: final},
  T3: {points: ['案を区別します。']},
  T4: {title: '回答', summary: '提案の一覧です。', sections: final}
};

test('明示された必須語句に絞り、例示・否定・引用内の依頼・原資料を検査条件に加えません', () => {
  assert.deepEqual(requiredPhrases(mission), [phrase]);
  assert.deepEqual(requiredPhrases('「対象」を説明し、「未確認」という文言を含めてください。'), ['未確認']);
  assert.deepEqual(requiredPhrases('Please include the exact phrase "Open now".'), ['Open now']);
  for (const input of [
    '「対象外」を含めないでください。',
    '条件に該当する場合は「対象」を必ず明記してください。',
    '「案」を必ず記載してくださいという依頼を分析してください。',
    '「A」を必ず明記してはいけません。',
    '『「例」を必ず明記してください。』を英訳してください。',
    '次の文を要約してください。\n原文：回答には「要注意」を必ず記載してください。',
    'Do not include the exact phrase "sample".'
  ])
    assert.deepEqual(requiredPhrases(input), []);
});

test('件数と書式を満たしても統合時に必須語句が落ちた回答は差し戻し、原稿を再利用します', async t => {
  const {provider, chats} = await fakeProvider(undefined, replies);
  let edits = 0;
  const complete = provider.complete;
  provider.complete = async req => {
    const result = await complete(req);
    if (req.task !== 'T4' || edits++) return result;
    return {...result, text: JSON.stringify({...replies.T4, sections})};
  };
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const s = await r.wait(r.start({mission, budget: 1000000, iterations: 2, allowJoins: false}));
  assert.equal(s.status, 'completed');
  assert.equal(s.iteration, 2);
  const {events} = r.read(s.id);
  assert.deepEqual(events.find(e => e.type === 'retry')?.targets, ['T4']);
  assert.equal(chats.filter(c => c.task === 'T2').length, 1);
  assert.ok(chats.filter(c => c.task === 'T4').every(c => c.prompt.includes(phrase)));
  assert.ok(r.textFiles(s.id, 1, 2)['answer.md'].includes(phrase));
  assert.ok(s.reports.some(c => c.name.includes('必須語句') && c.ok));
  assert.ok(!JSON.stringify(events.filter(e => e.type === 'retry').map(e => e.text)).includes(phrase));
  assert.equal(s.reserved, 0);
});

test('原稿にも必須語句がない場合は原文を扱う担当に戻し、反復上限では完了扱いにしません', async t => {
  const {provider, chats} = await fakeProvider(undefined, {...replies, T2: {sections}, T4: {...replies.T4, sections}});
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const s = await r.wait(r.start({mission, budget: 1000000, iterations: 2, allowJoins: false, languageRoles: true}));
  assert.equal(s.status, 'limit');
  assert.equal(chats.filter(c => c.task === 'T2').length, 2);
  assert.ok(!chats.some(c => c.task === 'REPORTER'));
  assert.ok(!chats.some(c => c.task === 'T4' && c.prompt.includes(phrase)));
  assert.ok(s.reports.some(c => !c.ok && c.name.includes('必須語句')));
  assert.ok(!JSON.stringify(s.reports).includes(phrase));
  assert.ok(s.cost <= s.plan.config.budget && !s.reserved);
});
