import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type ActionQuestion, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';

const kinds: LocalActions['tools'] = [
  {
    name: 'check',
    kind: 'read',
    signature: 'id:text, count?:integer, zoom?:float, exact?:boolean',
    readIntegerRanges: [{argument: 'count', minimum: 1, maximum: 5, publicDefault: 3}],
    readPurpose: '表示項目を確認します。',
    readHelp: 'PRIVATE_ARGUMENT_HINT'
  },
  {name: 'current', kind: 'read', signature: ''},
  {name: 'modify', kind: 'change', signature: 'id:text'},
  {name: 'manual', kind: 'describe', signature: 'name:text'}
];
const plan = {reads: 1, changes: 0, required: ['check']};
const check = (id: string, count: number | null = null) => ({
  name: 'check',
  arguments: JSON.stringify({id, count, zoom: null, exact: null})
});
const complete = (...sources: number[]) =>
  JSON.stringify({outcome: 'ready', actions: [], extension: [], sources, focus: []});
async function run(
  first: (q: ActionQuestion) => string | undefined,
  opts: Partial<LocalActions> = {},
  finish = complete(1)
) {
  const sent: unknown[] = [],
    turns: ActionQuestion[] = [];
  const program = localActions({
    mission: '表示内容を照合してください。',
    tools: kinds,
    plan,
    limits: {calls: 2, turns: 2, changes: 0},
    offerRead: 'feasible',
    selectReadings: 'required',
    guideReads: 'routes',
    readInterface: 'functions',
    async select(q) {
      turns.push(q);
      return turns.length === 1 ? first(q) : finish;
    },
    async invoke(action) {
      sent.push([action.name, JSON.parse(action.argumentsJson)]);
      return {ok: true, truncated: false, data: '照合用の値'};
    },
    ...opts
  });
  const {receipt} = await runOperations(program, new AbortController().signal);
  return {turns, sent, receipt};
}
test('現在の読取だけを型付きの関数にし、任意の null は既定値を挿入せず省きます', async () => {
  const id = '日本語 "field": 「A」';
  const {turns, sent, receipt} = await run(q => q.readFunctions?.encode([check(id)]));
  assert.equal(receipt.outcome, 'observed');
  assert.deepEqual(sent, [['check', {id}]]);
  const menu = turns[0].readFunctions!;
  assert.deepEqual(
    menu.tools.map(t => t.name),
    ['check', 'current']
  );
  const [read] = menu.tools;
  assert.equal(read.type, 'function');
  assert.equal(read.strict, true);
  assert.equal(read.parameters.additionalProperties, false);
  assert.deepEqual(read.parameters.required, ['id', 'count', 'zoom', 'exact']);
  assert.deepEqual(read.parameters.properties.count, {type: ['integer', 'null'], minimum: 1, maximum: 5});
  assert.ok(menu.bytes <= 18000);
  assert.ok(!JSON.stringify(menu.tools).includes('PRIVATE_ARGUMENT_HINT'));
  assert.equal(turns[1].readFunctions, undefined);
});
test('1応答で読取3件を提案しても残り2操作だけを実行し、最終判断を残します', async () => {
  const {
    turns,
    sent,
    receipt: r
  } = await run(
    q => q.readFunctions?.encode([check('a', 2), {name: 'current', arguments: '{}'}, check('c')]),
    {},
    complete(1, 2)
  );
  assert.deepEqual(sent, [
    ['check', {id: 'a', count: 2}],
    ['current', {}]
  ]);
  assert.deepEqual([r.outcome, r.calls, r.turns, r.limited, r.selectedReads], ['observed', 2, 2, 1, 2]);
  assert.equal(turns.length, 2);
  assert.equal(turns[1].readFunctions, undefined);
});
test('重複した要求や未確認の根拠を型変換で承認しません', async () => {
  const {receipt, sent} = await run(q => q.readFunctions?.encode([check('x'), check('x')]), {}, complete(2));
  assert.equal(receipt.repeated, 1);
  assert.deepEqual(sent, [['check', {id: 'x'}]]);
  assert.notEqual(receipt.outcome, 'observed');
});
test('未登録名、変更、説明、引数の欠落と型違い、重複キーは応答単位で拒否します', async () => {
  const {sent, turns} = await run(() => undefined);
  const menu = turns[0].readFunctions!;
  assert.ok(menu);
  for (const argumentsText of [
    '{}',
    '[]',
    '{"id":"v","zoom":null,"exact":false}',
    'not json',
    '{"id":3,"count":3,"zoom":null,"exact":null}',
    '{"id":"v","count":2,"zoom":null,"exact":"true"}',
    '{"id":"v","count":6,"zoom":null,"exact":true}',
    '{"id":"v","count":1.2,"zoom":0,"exact":false}',
    '{"id":"v","count":0,"zoom":1,"exact":true}',
    '{"id":"v","count":1,"zoom":1e999,"exact":true}',
    '{"id":"v","count":1,"zoom":{},"exact":true}',
    '{"id":"v","count":1,"zoom":1,"exact":true,"x":2}',
    '{"id":"v","count":1,"zoom":1,"exact":true,"__proto__":false}',
    '{"id":"v","\\u0069d":"w","count":1,"zoom":1,"exact":true}',
    check('z'.repeat(3401)).arguments,
    check('\ud800').arguments
  ])
    assert.equal(menu.encode([check('a'), {name: 'check', arguments: argumentsText}]), undefined);
  for (const name of ['manual', 'modify', 'other', 'constructor', 'toString'])
    assert.equal(menu.encode([check('a'), {name, arguments: '{}'}]), undefined);
  assert.equal(menu.encode([]), undefined);
  assert.equal(menu.encode([check('1'), check('2'), check('3'), check('4')]), undefined);
  assert.deepEqual(sent, []);
});
test('任意の真偽値や小数を勝手に文字列にせず、表示側で項目を書き換えても検査は変わりません', async () => {
  const {sent} = await run(q => {
    const view = q.readFunctions!;
    assert.ok(view);
    const fn = view.tools[0];
    fn.parameters.properties.count.maximum = 20;
    fn.name = 'modify';
    assert.equal(view.encode([check('v', 20)]), undefined);
    assert.equal(view.encode([{...check('v'), name: 'modify'}]), undefined);
    return view.encode([{name: 'check', arguments: '{"id":"sample","count":5,"zoom":0.75,"exact":false}'}]);
  });
  assert.deepEqual(sent, [['check', {id: 'sample', count: 5, zoom: 0.75, exact: false}]]);
});
test('未指定、初回計画、根拠が任意の経路には関数を載せません', async () => {
  for (const opts of [
    {readInterface: undefined},
    {offerRead: undefined},
    {plan: undefined, opening: 'compact' as const},
    {selectReadings: undefined}
  ]) {
    const {turns} = await run(() => undefined, opts);
    assert.equal(turns.length, 1);
    assert.ok(!Object.hasOwn(turns[0], 'readFunctions'));
  }
});
test('未対応の引数表現や関数名が一つでもあれば元の一覧だけを使います', async () => {
  for (const tool of [
    {name: 'top', signature: 'x:text,x?:integer'},
    {name: 'long', signature: 'x:list text'},
    {name: 'other', signature: 'x'},
    {name: 'other', signature: 'constructor:text'},
    {name: 'a'.repeat(65), signature: ''}
  ]) {
    const {turns} = await run(() => undefined, {tools: [...kinds, {kind: 'read', ...tool}]});
    assert.equal(turns.length, 1);
    assert.ok(!Object.hasOwn(turns[0], 'readFunctions'));
    assert.ok(turns[0].prompt.includes(tool.name));
  }
});
test('型情報が一覧の上限を超えたときは機能の一部だけを優先せず従来の表示で選べます', async () => {
  const tools = [
    ...kinds,
    ...Array.from({length: 95}, (_, n) => ({
      kind: 'read' as const,
      name: 'lookup' + n,
      signature: 'first:text,second?:integer'
    }))
  ];
  const raw = JSON.stringify({
    outcome: 'next',
    actions: [{name: 'check', argumentsJson: '{"id":"t"}'}],
    extension: [],
    sources: [],
    focus: []
  });
  const {turns, receipt} = await run(() => raw, {tools});
  assert.ok(turns.length > 0 && turns[0].prompt.includes('lookup94'));
  assert.equal(receipt.outcome, 'observed');
  assert.ok(!Object.hasOwn(turns[0], 'readFunctions'));
});

test('変更のある計画と最後の判断では呼出し可能な読取関数を渡しません', async () => {
  const writing: Partial<LocalActions> = {
    plan: {reads: 1, changes: 1, required: ['modify']},
    limits: {calls: 6, turns: 5, changes: 1},
    writer: {principal: 'local', approve: () => assert.fail('変更は未申請です'), lookup: () => undefined}
  };
  const {turns, sent} = await run(() => undefined, writing);
  assert.equal(turns.length, 1);
  assert.ok(!Object.hasOwn(turns[0], 'readFunctions'));
  assert.deepEqual(sent, []);
  const last = await run(q => q.readFunctions?.encode([check('first')]), {limits: {calls: 5, turns: 2, changes: 0}});
  assert.equal(last.turns.length, 2);
  assert.ok(!Object.hasOwn(last.turns[1], 'readFunctions'));
  assert.equal(last.receipt.outcome, 'observed');
});
test('型の合う提案でも取得失敗や途中の応答では根拠を得たことにしません', async () => {
  for (const ok of [false, true]) {
    const {receipt: r} = await run(q => q.readFunctions?.encode([check('v')]), {
      async invoke() {
        return ok ? {ok: true, truncated: true, data: '一部'} : {ok: false};
      }
    });
    assert.notEqual(r.outcome, 'observed');
    assert.equal(r.calls, 1);
    assert.equal(r.reads, 0);
    assert.equal(r.selectedReads ?? 0, 0);
  }
});
test('入力の小数や整数を別の値に丸めて送らず、同値の小数表記は受け取ります', async () => {
  const {turns} = await run(() => undefined);
  const tool = turns[0].readFunctions!;
  const convert = (n: string, f: string) =>
    tool.encode([{name: 'check', arguments: '{"id":"k","exact":null,"count":' + n + ',"zoom":' + f + '}'}]);
  assert.ok(convert('3.0', '1.20e-2'));
  assert.ok(convert('1e0', '0.0'));
  assert.equal(convert('5.0000000000000001', '1'), undefined);
  assert.equal(convert('1', '1e-999'), undefined);
  assert.equal(convert('1', '0.100000000000000025'), undefined);
});
test('関数に添える用途を現在の一覧に限定し、機能を増やしません', async () => {
  const {turns, sent} = await run(q => q.readFunctions?.encode([check('q')]));
  const q = turns[0],
    view = JSON.parse(q.prompt.split('\n').at(-1)!);
  const menu = q.readFunctions!;
  const logged = view.tools.filter((t: string[]) => t[0] === 'read');
  assert.deepEqual(
    menu.tools.map(t => t.name),
    logged.map((t: string[]) => t[1])
  );
  assert.equal(menu.tools[0].description, logged[0][3]);
  assert.deepEqual(sent, [['check', {id: 'q'}]]);
  assert.ok(menu.bytes >= Buffer.byteLength(JSON.stringify(menu.tools)));
  assert.equal(
    menu.tools.find(t => t.name === 'modify'),
    undefined
  );
});
