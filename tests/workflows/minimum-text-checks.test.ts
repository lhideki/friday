import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import {openAIModels} from '../../src/models/catalog.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {ordinaryProse} from '../../src/tools/verification/text.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const mission = '内容を整理し、分かりやすく説明してください。';
const sections = [
  {heading: '確認', body: '関係する情報を集めます。'},
  {heading: '手順', body: '順序を確認します。'}
];
const options = {mission, iterations: 2, strategy: 'single', allowJoins: false, languageRoles: true, budget: 5000000};
const checks = ['見出しの重複', '未展開のテンプレート', '文字化け'];
const document = JSON.stringify({
  title: '内容の整理',
  summary: '要点を確認します。',
  sections: [{heading: '最初の操作', kind: 'text', sources: ['answer'], body: sections[0].body}]
});

async function fixture(t: TestContext, change = {}, repair = false) {
  const {provider, chats} = await fakeProvider(undefined, {
    T1: {title: '確認', summary: '記録に基づきます。', points: ['手順を説明します。']},
    T2: {sections},
    T3: {points: ['順序を確認します。']},
    T4: {title: '回答', summary: '順序を示します。', sections},
    REPORTER: {note: '記録を参照してください。', document}
  });
  provider.catalog.models = [...openAIModels];
  const complete = provider.complete;
  let edits = 0;
  provider.complete = async request => {
    const reply = await complete(request);
    if (request.task !== 'T4' || (repair && edits++)) return reply;
    return {
      ...reply,
      text: JSON.stringify({...JSON.parse(reply.text!), sections: [sections[0], {...sections[1], ...change}]})
    };
  };
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const preview = r.preview(options);
  const budget = preview.budgetEstimate!.recommended;
  const threshold = budget * preview.observer!.budgetPolicy.extendedAtMultiple;
  return {r, chats, threshold, budget};
}

test('追加査読の予算境界をまたいでも本文の基本検査、報告契約と呼び出しは変わりません', async t => {
  const rows = [];
  for (const delta of [-1, 0]) {
    const {r, chats, threshold} = await fixture(t);
    const input = {...options, budget: threshold + delta};
    const plan = r.preview(input);
    const s = await r.wait(r.start(input));
    assert.equal(s.status, 'completed');
    assert.equal(s.briefing?.extended, delta === 0);
    assert.ok(checks.every(name => s.reports.filter(c => c.name.includes(name)).length === 1));
    const reporter = plan.officers?.find(o => o.role === 'Reporter');
    assert.ok(reporter?.document && s.officerNotes?.Reporter?.document);
    assert.deepEqual(
      s.plan.officers?.find(o => o.role === 'Reporter'),
      JSON.parse(JSON.stringify(reporter))
    );
    assert.ok(!s.plan.tasks.some(task => task.join));
    assert.equal(s.plan.config.budget, input.budget);
    assert.ok(!s.reserved && s.cost <= input.budget);
    rows.push({calls: chats.map(c => [c.task, c.model, c.effort]), reporter, cost: s.cost});
  }
  assert.deepEqual(rows[0], rows[1]);
});

test('通常の予算でも見出しの重複、未記入、文字化けを検出し、合格前に報告しません', async t => {
  for (const [change, name] of [
    [{heading: '確認'}, checks[0]],
    [{body: '手順は[要記入]です。'}, checks[1]],
    [{body: '手順は{{説明}}です。'}, checks[1]],
    [{body: '順序を確\uFFFDします。'}, checks[2]]
  ] as const) {
    const {r, chats, budget} = await fixture(t, change);
    const s = await r.wait(r.start({...options, budget, iterations: 1}));
    assert.equal(s.briefing?.extended, false);
    assert.equal(s.status, 'limit', name);
    assert.ok(s.reports.some(c => !c.ok && c.name.includes(name) && c.target === 'T4'));
    assert.ok(!chats.some(c => c.task === 'REPORTER'));
    assert.ok(!s.reserved && s.cost <= budget);
  }
});

test('未展開の仮置きを統合だけで修正し、上限と Reporter の枠を維持します', async t => {
  const {r, chats, budget} = await fixture(t, {body: '手順は[要記入]です。'}, true);
  const input = {...options, budget};
  const reporter = r.preview(input).officers?.find(o => o.role === 'Reporter');
  assert.ok(reporter?.document);
  const s = await r.wait(r.start(input));
  assert.equal(s.status, 'completed');
  assert.equal(s.iteration, 2);
  assert.equal(s.plan.config.budget, budget);
  assert.deepEqual(
    s.plan.officers?.find(o => o.role === 'Reporter'),
    JSON.parse(JSON.stringify(reporter))
  );
  assert.equal(chats.filter(c => c.task === 'T2').length, 1);
  assert.equal(chats.filter(c => c.task === 'T4').length, 2);
  assert.equal(chats.filter(c => c.task === 'REPORTER').length, 1);
  assert.ok(s.officerNotes?.Reporter?.document);
  const {events} = r.read(s.id);
  assert.deepEqual(
    events.filter(e => e.type === 'retry').map(e => e.targets),
    [['T4']]
  );
  assert.ok(events.every(e => e.total + e.reserved <= budget));
  assert.doesNotMatch(r.textFiles(s.id, s.rev, s.iteration)['answer.md'], /要記入/);
  assert.equal(s.reserved, 0);
});

test('テンプレートの明示指定や追加査読の辞退を尊重します', async t => {
  for (const request of [
    '入力用のテンプレートを作成し、「[要記入]」を含めてください。',
    mission + '追加査読は不要です。'
  ]) {
    const {r, chats} = await fixture(t, {body: '入力欄は[要記入]です。'});
    const s = await r.wait(r.start({...options, mission: request, budget: 1500000}));
    assert.equal(s.briefing?.extended, false);
    assert.equal(s.status, 'completed', request);
    assert.ok(!chats.some(c => c.task === 'U1'));
    assert.equal(s.reserved, 0);
  }
});

test('明示された入力欄を残し、予算境界の両側で書き直しを求めません', async t => {
  for (const request of [
    'メールのテンプレートを書いてください。未入力箇所は「[要記入]」で示してください。',
    'ひな形を書いてください。',
    '未入力箇所は「[要記入]」で示してください。'
  ]) {
    for (const budget of [1500000, 6000000]) {
      const {r, chats} = await fixture(t, {body: '入力欄は[要記入]です。'});
      const s = await r.wait(r.start({...options, mission: request, budget}));
      assert.equal(s.briefing?.extended, budget === 6000000);
      assert.equal(s.status, 'completed', request);
      assert.equal(chats.filter(c => c.task === 'T4').length, 1);
      assert.equal(chats.filter(c => c.task === 'REPORTER').length, 1);
      const files = r.textFiles(s.id, s.rev, s.iteration);
      assert.equal(JSON.parse(files['answer.json']).sections[1].body, '入力欄は[要記入]です。');
      assert.ok(files['answer.md'].includes('\\[要記入\\]'));
      if (s.briefing?.extended) {
        assert.ok(s.reports.some(c => c.name.includes('見出しの重複')));
        assert.ok(s.reports.some(c => c.name.includes('文字化け')));
      }
      assert.ok(!s.reserved && s.cost <= budget);
    }
  }
});

test('禁止や引用では検査を緩めず、原文・形式が指定された場合には範囲を広げません', () => {
  const prose = {kind: 'general', format: 'text', name: '回答', goal: mission};
  for (const request of [
    '同じ見出しを使わないでください。',
    'テンプレートを作成せず、手順を書いてください。',
    'テンプレートを書いてはいけません。',
    'テンプレートを書かずに説明してください。',
    '「[要記入]」を含めないでください。',
    '「[要記入]」で示さないでください。',
    '「[要記入]」で示してはいけません。',
    '「未入力箇所は『[要記入]』で示してください」との依頼を説明してください。',
    '「未入力箇所は『[要記入]』で示してください」を例に、結果を表で示してください。',
    '内容を説明してください。\n原文：未入力箇所は「[要記入]」で示してください。',
    'Do not create a template.',
    '「テンプレートを作成してください」という依頼を説明してください。'
  ])
    assert.ok(ordinaryProse(prose, request), request);
  for (const request of [
    '原文のまま書いてください。',
    '同じ見出しを繰り返してください。',
    '「[要記入]」を含めてください。',
    '仮の箇所を「[要記入]」としてください。',
    '空欄は『{{名前}}』で表してください。',
    '入力用のテンプレートを提供してください。',
    'Please create a template.'
  ])
    assert.ok(!ordinaryProse(prose, request), request);
  for (const extra of [{file: 'result.txt'}, {previewOnly: true}, {purpose: 'code'}, {kind: 'analysis'}])
    assert.ok(!ordinaryProse({...prose, ...extra}, mission));
});

test('明示した記号に該当しない仮置きは拡張検査で引き続き検出します', async t => {
  const {r, chats} = await fixture(t, {body: '入力欄は[要記入]、別の箇所は{{未入力}}です。'});
  const s = await r.wait(r.start({...options, mission: '入力欄は「[要記入]」で示してください。', budget: 6000000}));
  assert.equal(s.briefing?.extended, true);
  assert.equal(s.status, 'limit');
  assert.ok(s.reports.some(c => c.name.includes('未展開') && !c.ok));
  assert.ok(!chats.some(c => c.task === 'REPORTER'));
  assert.equal(s.reserved, 0);
});
