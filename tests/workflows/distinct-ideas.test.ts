import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import type {Section} from '../../src/contracts/index.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const mission = '異なるアイデアを3つ提案してください。';
const options = {mission, iterations: 1, languageRoles: true, allowJoins: false, budget: 1000000};
const sections = ['記録します。', '準備します。', '見直します。'].map((body, i) => ({heading: '案' + (i + 1), body}));
const repeated = sections.map(s => ({...s, body: '同一の提案本文です。'}));

async function fixture(t: TestContext, answer: Section[], draft = sections) {
  const {provider, chats} = await fakeProvider(undefined, {
    T1: {title: '提案', summary: '条件を確認します。', points: ['3件を示します。']},
    T2: {sections: draft},
    T3: {points: ['件数を確認します。']},
    T4: {title: '回答', summary: '異なる案を提示します。', sections: answer}
  });
  const runtime = new Runtime({dir: ':memory:', provider});
  t.after(() => runtime.close());
  return {runtime, provider, chats};
}

test('連番だけが違う同一提案を数えず、統合だけを修正した後に報告します', async t => {
  const {runtime, provider, chats} = await fixture(t, sections);
  const complete = provider.complete;
  let edits = 0;
  provider.complete = async req => {
    const reply = await complete(req);
    if (req.task !== 'T4' || edits++) return reply;
    return {...reply, text: JSON.stringify({...JSON.parse(reply.text!), sections: repeated})};
  };
  const s = await runtime.wait(runtime.start({...options, iterations: 2}));
  assert.equal(s.status, 'completed');
  assert.equal(s.iteration, 2);
  const {events} = runtime.read(s.id);
  assert.deepEqual(events.find(e => e.type === 'retry')?.targets, ['T4']);
  assert.equal(chats.filter(c => c.task === 'T2').length, 1);
  assert.equal(chats.filter(c => c.task === 'REPORTER').length, 1);
  assert.deepEqual(JSON.parse(runtime.textFiles(s.id, s.rev, 2)['answer.json']).sections, sections);
  assert.ok(s.cost <= options.budget && !s.reserved);
});

test('一部だけが重複した案も検出し、原稿から重複していれば両方に戻します', async t => {
  for (const labels of [
    ['案１', '案２', '案３'],
    ['①', '②', '③'],
    ['第1案', '第2案', '第3案'],
    ['Idea 1', 'Idea 2', 'Idea 3']
  ]) {
    const list = labels.map((heading, i) => ({heading, body: i === 1 ? sections[1].body : repeated[i].body}));
    const {runtime, chats} = await fixture(t, list, list);
    const s = await runtime.wait(runtime.start(options));
    assert.equal(s.status, 'limit');
    assert.deepEqual(
      s.reports
        .filter(c => !c.ok)
        .map(c => c.target)
        .sort(),
      ['T2', 'T4']
    );
    assert.ok(!JSON.stringify(s.reports).includes(repeated[0].body));
    assert.ok(!chats.some(c => c.task === 'REPORTER'));
    assert.equal(s.reserved, 0);
  }
});

test('見出し自体に内容がある案、異なる本文、繰り返しの指定や比較表現は残します', async t => {
  for (const [request, list] of [
    [mission, ['記録', '準備', '見直し'].map(heading => ({heading, body: '朝に行います。'}))],
    [mission, sections],
    ['アイデアを3つ提案し、各項目で同じ本文を繰り返してください。', repeated],
    ['アイデアを3つ提案してください。内容の重複を許可します。', repeated],
    ['アイデアを3つ提案してください。重複可。', repeated],
    ['Give me 3 ideas. Use the same description for each.', repeated],
    ['比較の要点を3つ挙げてください。', repeated]
  ] as const) {
    const {runtime} = await fixture(t, list);
    const s = await runtime.wait(runtime.start({...options, mission: request}));
    assert.equal(s.plan.delivery.count, 3);
    assert.equal(s.status, 'completed');
    assert.equal(s.iteration, 1);
  }
});

test('繰り返しの禁止や引用文は同一提案を許可する指示にしません', async t => {
  for (const request of [
    'アイデアを3つ提案し、同じ本文を繰り返してはいけません。',
    'アイデアを3つ提案し、同じ内容にならないようにしてください。',
    'アイデアを3つ提案し、重複を許可しません。',
    'アイデアを3つ提案し、同じ説明を使わずにお願いします。',
    'Give me 3 ideas. Avoid using the same description.',
    '「同じ本文を繰り返して」の改善アイデアを3つ提案してください。',
    'Give me 3 ideas. Do not repeat the same text.'
  ]) {
    const {runtime} = await fixture(t, repeated);
    const s = await runtime.wait(runtime.start({...options, mission: request}));
    assert.equal(s.status, 'limit', request);
    assert.ok(s.reports.some(c => !c.ok && c.target === 'T4' && c.name.includes('番号だけ')));
  }
});
