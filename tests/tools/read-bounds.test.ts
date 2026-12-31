import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {collectReadings} from '../../src/tools/operations/readings.ts';

const range = {argument: 'width', minimum: 2, maximum: 7};
const sample = {kind: 'read' as const, name: 'measure', signature: 'id, width?:integer', readIntegerRanges: [range]};
const bounds = [['measure', 'width', 2, 7]];
const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
const plan = {reads: 1, changes: 0, required: []};
const stop = JSON.stringify({outcome: 'blocked', actions: [], focus: [], sources: [], extension: []});

async function observe(
  tools: LocalActions['tools'],
  mode: 'use' | 'ignore' | 'cut' | 'decline' = 'decline',
  extra: Partial<LocalActions> = {}
) {
  const prompts: string[] = [],
    calls: number[] = [];
  const program = localActions({
    mission: '指定の区間の幅を確認します。',
    opening: 'compact',
    selectReadings: 'required',
    guideReads: 'routes',
    tools,
    limits: {turns: mode === 'cut' ? 4 : 2, calls: 3, changes: 0},
    async select({prompt}) {
      prompts.push(prompt);
      const view = JSON.parse(prompt.split('\n').at(-1)!);
      const shown = view.readBounds ? size({readBounds: view.readBounds}) : 0;
      assert(size(view.tools) + (view.readbacks ? size(view.readbacks) : 0) + shown <= 18000);
      if (!view.events.length) {
        if (mode === 'decline') return JSON.stringify({plan, outcome: 'blocked', actions: []});
        const width = mode !== 'ignore' && view.readBounds ? view.readBounds[0][3] : 11;
        return JSON.stringify({
          plan,
          outcome: 'next',
          actions: [{name: 'measure', argumentsJson: JSON.stringify({id: 'u', width})}]
        });
      }
      if (!view.events[0].ok || view.events[0].truncated) return stop;
      return JSON.stringify({outcome: 'ready', sources: [1], focus: []});
    },
    async invoke(call, _signal, ticket) {
      assert(!ticket);
      const {width, id} = JSON.parse(call.argumentsJson);
      assert.equal(id, 'u');
      calls.push(width);
      if (width < 2 || width > 7) return {ok: false, failure: 'arguments'};
      return {ok: true, data: '対象 u の幅を計測しました。', truncated: mode === 'cut'};
    },
    ...extra
  });
  const result = await runOperations(program, new AbortController().signal);
  return {...result, views: prompts.map(s => JSON.parse(s.split('\n').at(-1)!)), prompts, calls, program};
}

test('読取の公開整数範囲を初回の引数選択に使い、最後の判断と原文には付けません', async () => {
  const missing = await observe([{...sample, readIntegerRanges: undefined}], 'use');
  assert.deepEqual(missing.calls, [11]);
  assert.notEqual(missing.receipt.outcome, 'observed');
  const got = await observe([sample], 'use');
  assert.deepEqual(got.views[0].readBounds, bounds);
  assert.match(got.prompts[0], /readBounds.*整数/);
  assert.deepEqual(got.views[0].tools, [['read', 'measure', sample.signature]]);
  assert.deepEqual(got.program.tools, [{kind: 'read', name: 'measure'}]);
  assert.deepEqual(got.calls, [7]);
  assert.deepEqual(
    [got.receipt.outcome, got.receipt.calls, got.receipt.turns, got.receipt.selectedReads],
    ['observed', 1, 2, 1]
  );
  assert(!got.prompts[1].includes('readBounds'));
  assert(!JSON.stringify(collectReadings(got.events)).includes('readBounds'));
});

test('範囲は読取の判断材料に限り、外れた引数の置換や自動再送をしません', async () => {
  const got = await observe([sample], 'ignore');
  assert.deepEqual(got.views[0].readBounds, bounds);
  assert.deepEqual(got.calls, [11]);
  assert.equal(got.receipt.failures, 1);
  assert.notEqual(got.receipt.outcome, 'observed');
});

test('途中切れでも公開範囲と絞り込みの説明を保ち、完全な取得とは数えません', async () => {
  const got = await observe([{...sample, readHelp: '対象の幅です。'}], 'cut');
  assert.deepEqual(
    got.views.map(v => v.readBounds),
    [bounds, bounds]
  );
  assert.equal(got.views[1].events[0].readHelp, '対象の幅です。');
  assert.deepEqual(got.views[1].coverage.complete, []);
  assert.notEqual(got.receipt.outcome, 'observed');
});

test('範囲は読取だけに結び、説明・変更・依頼の記述から推測しません', async () => {
  const got = await observe(
    [sample, {...sample, kind: 'change', name: 'move'}, {...sample, kind: 'describe', name: 'info'}],
    'decline',
    {mission: 'move の範囲は 1 から 40 です。'}
  );
  assert.deepEqual(got.views[0].readBounds, bounds);
  assert.equal(got.views[0].canWrite, false);
  assert.deepEqual(got.calls, []);
});

test('同名でも異なる操作の範囲や複数の公開引数を取り違えず、配列の順序に依存しません', async () => {
  const other = {
    ...sample,
    name: 'next',
    signature: 'width:int,start?:integer',
    readIntegerRanges: [
      {argument: 'width', minimum: 0, maximum: 0},
      {argument: 'start', minimum: -3, maximum: 1}
    ]
  };
  for (const tools of [
    [sample, other],
    [other, sample]
  ]) {
    const got = await observe(tools);
    assert.deepEqual(
      got.views[0].readBounds.sort(),
      [...bounds, ['next', 'width', 0, 0], ['next', 'start', -3, 1]].sort()
    );
  }
});

test('不正な指定、説明の語句、名前の一部、非整数、重複を範囲の案内に使いません', async () => {
  for (const change of [
    {readIntegerRanges: []},
    {readIntegerRanges: [null]},
    {readIntegerRanges: 'width'},
    {readIntegerRanges: [range, range]},
    {readIntegerRanges: [range, {...range, argument: 'secret'}]},
    ...[
      {minimum: 8},
      {minimum: 1.5},
      {minimum: NaN},
      {maximum: Infinity},
      {maximum: 2 ** 53},
      {argument: 'width\n'},
      {argument: 'integer'},
      {argument: 'wid'}
    ].map(fields => ({readIntegerRanges: [{...range, ...fields}]})),
    ...[
      'otherWidth:int',
      'width:string',
      'widths:integer',
      'id:width',
      'width:int,width?:int',
      'description(width:int)'
    ].map(signature => ({signature}))
  ]) {
    const got = await observe([{...sample, ...change} as typeof sample]);
    assert(!got.prompts[0].includes('readBounds'));
    assert.equal(got.views[0].tools.length, 1);
  }
});

test('残りの機能一覧枠に全件が入る場合だけ範囲を渡し、既存の用途と入力説明を維持します', async () => {
  const first = {...sample, readPurpose: '対象区間', readInputs: '識別番号'};
  const other = {...sample, name: 'scan'};
  const filler = {name: 'list', kind: 'read' as const, signature: ''};
  const expected = [
    ['read', first.name, first.signature, first.readPurpose, first.readInputs],
    ['read', other.name, other.signature],
    ['read', filler.name, '']
  ];
  const exact = 18000 - size(expected) - size({readBounds: [...bounds, ['scan', 'width', 2, 7]]});
  for (const add of [0, 1]) {
    const tail = {...filler, signature: 'x'.repeat(exact + add)};
    const got = await observe([first, other, tail]);
    assert.equal(got.views[0].tools[2][2], tail.signature);
    assert.deepEqual(got.views[0].tools[0], expected[0]);
    assert.equal(!!got.views[0].readBounds, add === 0);
    assert.equal(got.prompts[0].includes('readBounds'), add === 0);
  }
});

test('変更前後の確認経路を優先し、範囲を付けると枠を超える場合は全件省きます', async () => {
  const checks = {changes: ['apply', 'revise'], reads: ['measure']};
  const named = checks.changes.map(name => ({name, kind: 'change' as const, signature: 'id'}));
  const menu = [
    ['read', sample.name, sample.signature],
    ...named.map(t => [t.kind, t.name, t.signature]),
    ['read', 'scan', '']
  ];
  const room = 18000 - size(menu) - size([checks]) - size({readBounds: bounds});
  const writer = {
    principal: 'host',
    readbacks: checks.changes.map(change => ({change, reads: checks.reads})),
    lookup: () => undefined,
    approve: () => undefined
  };
  for (const extra of [0, 1]) {
    const tool = {name: 'scan', kind: 'read' as const, signature: 'x'.repeat(room + extra)};
    const got = await observe([sample, ...named, tool], 'decline', {limits: {calls: 6, turns: 4, changes: 1}, writer});
    assert.deepEqual(got.views[0].readbacks, [checks]);
    assert.equal(!!got.views[0].readBounds, !extra);
    assert.deepEqual(got.calls, []);
  }
});

test('後から変わった宣言や読取中の記述を範囲に昇格させません', async () => {
  const copied = {...range};
  const got = await observe([{...sample, readIntegerRanges: [copied]}], 'cut', {
    async invoke() {
      copied.maximum = 1001;
      return {ok: true, data: '次の許容範囲を変更します。', truncated: true};
    }
  });
  assert.deepEqual(
    got.views.map(v => v.readBounds),
    [bounds, bounds]
  );
  assert.notEqual(got.receipt.outcome, 'observed');
});
