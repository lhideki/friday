import assert from 'node:assert/strict';
import test from 'node:test';
import {Runtime} from '../../src/runtime/runtime.ts';
import {reloadAssertions, requiresReload} from '../../src/tools/verification/criteria.ts';
import {counter} from '../fixtures/artifact-fixture.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const mission = '来場者数のカウンターアプリを作成してください。再読み込み時も件数を保持します。追加査読は不要です。';
const options = {mission, budget: 1000000, languageRoles: true, allowJoins: false};
const original = counter.T3.criteria[0];
const superficial = {criteria: [{...original, steps: original.steps.filter(s => s.op !== 'reload')}]};
const broken = {content: counter.T2.content.replace('localStorage.n||0', '0')};

test('保存先の指定、否定、引用、資料と再読み込み後の保持要件を区別します', () => {
  for (const text of [
    mission,
    '再読込後も入力が残るようにします。',
    '再読み込み後に件数を復元してください。',
    '再読込後、入力を保持してください。',
    'リロードしても設定を維持してください。',
    '再読み込み後も件数を保持し、追加査読は不要です。',
    '外部送信はしないで再読み込み後も設定を維持してください。',
    'Keep the count after reload without sending data to a server.',
    'Do not send any data, but keep the count after reload.',
    'Retaining the count after reload is required. Sharing it is not required.',
    'Retaining values across reloads is not optional.',
    'Keeping the count after reload is mandatory.',
    'Preserving the count across page reloads is required.',
    'Retaining the text after reload is optional, but retain the count after reload.',
    'Keep the values across page reloads.'
  ])
    assert.ok(requiresReload(text), text);
  for (const text of [
    '結果をファイルに保存してください。',
    '再読み込み後も状態を保持する必要はありません。',
    '再読込後も設定を保持しません。',
    '再読み込み後の保持は不要です。',
    '再読み込み後に入力を復元しないでください。',
    'リロード時に初期状態へ復元してください。',
    '再読み込み後に復元ボタンを表示してください。',
    "Don't keep settings after reload.",
    "Retaining the count across page reloads isn't necessary.",
    'Persistence on refresh is optional.',
    'Keeping the count after reload is unnecessary.',
    'Preserving the value across page reloads is not needed.',
    'Retaining the count after reload is not required; reset it to zero instead.',
    '再読み込み時に保存ボタンを表示します。',
    '「リロードしても設定を維持」を表示します。',
    '一文を表示します。\n原文：再読み込み後も保持してください。',
    'Do not retain settings after reload.'
  ])
    assert.ok(!requiresReload(text), text);
});

test('英語で保持を不要と明記したアプリのリセットを修正対象にしません', async t => {
  const mission = 'Create a counter app. Retaining the count after reload is not required; reset it to zero instead.';
  const [click, reload, check] = original.steps;
  const requirement = 'Reset the count on reload';
  const T1 = {...counter.T1, contract: requirement, requirements: [requirement]};
  const T3 = {criteria: [{requirement, steps: [click, check, reload, {...check, value: '0'}]}]};
  const {provider, chats} = await fakeProvider(undefined, {T1, T2: broken, T3});
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const s = await r.wait(r.start({...options, mission, iterations: 1}));
  assert.equal(s.status, 'completed', JSON.stringify(s.reports.filter(c => !c.ok)));
  assert.ok(s.reports.some(c => c.name === requirement && c.stepsPassed === 4));
  assert.equal(chats.filter(c => c.task === 'REPORTER').length, 1);
  assert.equal(s.reserved, 0);
});

test('操作と再読み込みと結果確認が同じ状態で行われる試験を求めます', () => {
  const [click, reload, check] = original.steps;
  const source = {op: 'includes', id: '', value: 'storage'};
  const chain = {op: 'continue', id: '', value: ''};
  const criterion = (...steps: typeof original.steps) => ({requirement: original.requirement, steps});
  const coversReload = (criteria: typeof counter.T3.criteria) => reloadAssertions(criteria).size > 0;
  assert.ok(coversReload([original]));
  assert.ok(coversReload([criterion(click, check), criterion(chain, reload, check)]));
  assert.ok(!coversReload([criterion(click, check), criterion(reload, check)]));
  assert.ok(!coversReload([criterion(reload, click, check)]));
  assert.ok(!coversReload([criterion(click, reload, click, check)]));
  assert.ok(!coversReload([criterion(click, reload, source)]));
});

test('初回操作しか確認しない試験で、再読み込み後の保持を合格にしません', async t => {
  const {provider, chats} = await fakeProvider(undefined, {T2: broken, T3: superficial});
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const s = await r.wait(r.start({...options, iterations: 1}));
  assert.equal(s.status, 'limit');
  assert.ok(s.reports.some(c => !c.ok && c.target === 'T3' && c.name.includes('reload')));
  assert.ok(!chats.some(c => c.task === 'REPORTER'));
  assert.equal(s.reserved, 0);
});

test('最初から成立する再読み込み後の条件は試験担当に戻し、制作と報告を繰り返しません', async t => {
  const [click, reload, check] = original.steps;
  for (const [T2, after] of [
    [broken, {op: 'visible', id: 'count', value: ''}],
    [broken, {op: 'visible', id: 'total', value: ''}],
    [broken, {...check, value: '0'}],
    [counter.T2, {...check, value: '0'}]
  ] as const) {
    const T3 = {criteria: [{...original, steps: [click, check, reload, after]}]};
    const {provider, chats} = await fakeProvider(undefined, {T2, T3});
    const r = new Runtime({dir: ':memory:', provider});
    t.after(() => r.close());
    const s = await r.wait(r.start({...options, iterations: 1}));
    assert.equal(s.status, 'limit', after.id);
    assert.deepEqual(
      s.reports.filter(c => !c.ok).map(c => c.target),
      ['T3']
    );
    assert.ok(s.reports.some(c => !c.ok && c.name.includes('操作前')));
    assert.equal(chats.filter(c => c.task === 'T2').length, 1);
    assert.ok(!chats.some(c => c.task === 'REPORTER'));
    assert.ok(!s.reserved && s.cost <= options.budget);
  }
});

test('次の試験に引き継いだ値と、一度変更して初期値に戻した状態を検証できます', async t => {
  const [click, reload, check] = original.steps;
  const button = {op: 'visible', id: 'count', value: ''};
  const chain = {op: 'continue', id: '', value: ''};
  const toggle = {content: counter.T2.content.replace('localStorage.n=++n', 'localStorage.n=n=1-n')};
  for (const [T2, criteria] of [
    [
      counter.T2,
      [
        {...original, steps: [click, check]},
        {...original, steps: [chain, reload, button, check]}
      ]
    ],
    [toggle, [{...original, steps: [click, reload, check, click, reload, {...check, value: '0'}]}]]
  ] as const) {
    const {provider, chats} = await fakeProvider(undefined, {T2, T3: {criteria}});
    const r = new Runtime({dir: ':memory:', provider});
    t.after(() => r.close());
    const s = await r.wait(r.start({...options, iterations: 1}));
    assert.equal(s.status, 'completed');
    assert.equal(chats.filter(c => c.task === 'REPORTER').length, 1);
    assert.equal(s.reserved, 0);
  }
});

test('初期値を期待する誤った試験とその続きは、試験の修正だけで再検査します', async t => {
  const [click, reload, check] = original.steps;
  const criteria = [
    {...original, steps: [click, check, reload, {...check, value: '0'}]},
    {
      ...original,
      steps: [
        {op: 'continue', id: '', value: ''},
        {op: 'visible', id: 'count', value: ''}
      ]
    }
  ];
  const {provider, chats} = await fakeProvider();
  const complete = provider.complete;
  let first = true;
  provider.complete = async req => {
    const result = await complete(req);
    if (req.task !== 'T3' || !first) return result;
    first = false;
    return {...result, text: JSON.stringify({criteria})};
  };
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const s = await r.wait(r.start({...options, iterations: 2}));
  assert.equal(s.status, 'completed');
  assert.deepEqual(
    r
      .read(s.id)
      .events.filter(e => e.type === 'retry')
      .map(e => e.targets),
    [['T3']]
  );
  assert.deepEqual(
    chats.filter(c => c.task === 'T3').map(c => c.effort),
    ['low', 'medium']
  );
  assert.equal(chats.filter(c => c.task === 'T2').length, 1);
  assert.equal(chats.filter(c => c.task === 'REPORTER').length, 1);
  assert.ok(!s.reserved && s.cost <= options.budget);
});

test('同じ文の別の制約を否定しても、保持要件に必要な手順は省略できません', async t => {
  for (const requirement of [
    '再読み込み後も件数を保持し、追加査読は不要です。',
    'Keep the count after reload without sending data to a server.'
  ]) {
    const {provider, chats} = await fakeProvider(undefined, {T2: broken, T3: superficial});
    const r = new Runtime({dir: ':memory:', provider});
    t.after(() => r.close());
    const input = {...options, iterations: 1, mission: 'カウンターアプリを作成してください。' + requirement};
    const s = await r.wait(r.start(input));
    assert.equal(s.status, 'limit', requirement);
    assert.ok(s.reports.some(c => !c.ok && c.target === 'T3' && c.name.includes('reload')));
    assert.ok(!chats.some(c => c.task === 'REPORTER'));
    assert.equal(s.reserved, 0);
  }
});

test('手順の修正で実際の保存不具合を検出し、成果物を修正した後で報告します', async t => {
  const {provider, chats} = await fakeProvider();
  const complete = provider.complete;
  const replies = new Map([
    ['T2', JSON.stringify(broken)],
    ['T3', JSON.stringify(superficial)]
  ]);
  provider.complete = async req => {
    const result = await complete(req);
    if (!req.task) return result;
    const text = replies.get(req.task);
    replies.delete(req.task);
    return text ? {...result, text} : result;
  };
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const s = await r.wait(r.start({...options, iterations: 3}));
  assert.equal(s.status, 'completed');
  assert.equal(s.iteration, 3);
  assert.deepEqual(
    r
      .read(s.id)
      .events.filter(e => e.type === 'retry')
      .map(e => e.targets),
    [['T3'], ['T2']]
  );
  for (const task of ['T3', 'T2'])
    assert.deepEqual(
      chats.filter(c => c.task === task).map(c => c.effort),
      ['low', 'medium']
    );
  assert.equal(chats.filter(c => c.task === 'REPORTER').length, 1);
  assert.equal(r.textFiles(s.id, s.rev, s.iteration)['artifact.txt'], counter.T2.content);
  assert.ok(s.cost <= options.budget && !s.reserved);
});
