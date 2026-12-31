import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions} from '../../src/agents/local-actions.ts';
import {planReadSizes} from '../../src/agents/read-sizing.ts';
import {normalize} from '../../src/tools/operations/checks.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {collectReadings} from '../../src/tools/operations/readings.ts';

const scope = {argument: 'width', minimum: 2, maximum: 50, publicDefault: 36};
const tool = {
  name: 'catalog',
  kind: 'read' as const,
  signature: 'zone:text,width?:integer',
  readIntegerRanges: [scope],
  readPageSize: 'width'
};
const bytes = (x: unknown) => Buffer.byteLength(JSON.stringify(x));
const closed = {actions: [], extension: [], sources: [], focus: []};
const plan = {reads: 1, changes: 0, fixedLookups: [], changeTools: []};
const call = (width: unknown, zone = 'U') => ({name: 'catalog', argumentsJson: JSON.stringify({zone, width})});
const options = (extra: Partial<LocalActions> = {}): LocalActions => ({
  tools: [tool],
  mission: '指定区画の対象を確認して値を伝えてください。',
  limits: {calls: 4, turns: 4, changes: 0},
  opening: 'routed',
  selectReadings: 'required',
  select: async () => undefined,
  invoke: async () => ({ok: false}),
  ...extra
});
function parse(prompt: string) {
  const view = JSON.parse(prompt.split('\n').at(-1)!);
  const {tools, readBounds, readDefaults, readbacks, readSizing} = view;
  const used =
    bytes(tools) +
    [readbacks, readBounds && {readBounds}, readDefaults && {readDefaults}, readSizing && {readSizing}].reduce(
      (sum: number, v) => sum + (v ? bytes(v) : 0),
      0
    );
  assert.ok(used <= 18000);
  assert.equal(prompt.split('\n')[0].includes('readSizing'), !!readSizing);
  return view;
}
async function run(extra: Partial<LocalActions> = {}) {
  const program = localActions(options(extra));
  return runOperations(program, new AbortController().signal);
}
async function survey(variants: LocalActions['tools'], extra: Partial<LocalActions> = {}) {
  const views: ReturnType<typeof parse>[] = [];
  await run({
    tools: variants,
    ...extra,
    select: async ({prompt}) => {
      views.push(parse(prompt));
      return undefined;
    }
  });
  return views[0];
}

test('ホストが指定した任意の取得件数だけ、正の公開範囲の両端に対する倍率を均衡させます', async () => {
  const another = {
    ...tool,
    name: 'second',
    signature: 'amount?:int',
    readIntegerRanges: [{argument: 'amount', minimum: 4, maximum: 81}],
    readPageSize: 'amount'
  };
  const v = await survey([tool, another]);
  assert.deepEqual(v.readSizing, {
    probe: [
      ['catalog', 'width', 10],
      ['second', 'amount', 18]
    ],
    narrow: []
  });
  assert.deepEqual(v.readDefaults, [['catalog', 'width', 36]]);
  assert.deepEqual(v.readBounds, [
    ['catalog', 'width', 2, 50],
    ['second', 'amount', 4, 81]
  ]);
  assert.equal(v.remainingDecisions, 4);
});
test('件数の指定がない一覧、権限違い、曖昧な上限では初回候補を作りません', async () => {
  for (const variant of [
    {...tool, readPageSize: undefined},
    {...tool, readPageSize: 'zone'},
    {...tool, kind: 'change' as const},
    {...tool, kind: 'describe' as const},
    {...tool, signature: 'width:int'},
    {...tool, signature: 'width?:text'},
    {...tool, signature: 'width?:int,width?:int'},
    {...tool, readIntegerRanges: [scope, scope]},
    {...tool, readIntegerRanges: [{...scope, minimum: 0}]},
    {...tool, readIntegerRanges: [{...scope, minimum: scope.maximum}]},
    {...tool, readIntegerRanges: [{...scope, maximum: Infinity}]}
  ])
    assert.equal((await survey([variant])).readSizing, undefined);
  for (const v of [{selectReadings: undefined}, {opening: 'assessed' as const}, {opening: 'compact' as const}])
    assert.equal((await survey([tool], v)).readSizing, undefined);
});
test('候補だけが枠を超える場合も元の範囲と公開既定値を保ちます', async () => {
  const head = await survey([tool]);
  const room =
    18000 - bytes(head.tools) - bytes({readBounds: head.readBounds}) - bytes({readDefaults: head.readDefaults});
  const long = {...tool, signature: tool.signature + ',' + 'i'.repeat(room - 1)};
  const small = await survey([long]);
  assert.deepEqual(small.readBounds, head.readBounds);
  assert.deepEqual(small.readDefaults, head.readDefaults);
  assert.equal(small.readSizing, undefined);
});
test('初回の広すぎる読取を見直すとき、同じ呼出の続きと別の小さな観測を区別します', async () => {
  const calls: unknown[] = [];
  const views: ReturnType<typeof parse>[] = [];
  const {receipt, events} = await run({
    limits: {turns: 3, calls: 2, changes: 0},
    async select({prompt}) {
      const view = parse(prompt);
      views.push(view);
      if (!view.events.length) return JSON.stringify({plan, outcome: 'next', actions: [call(32)]});
      if (view.events.length === 1) {
        const a = view.readSizing?.narrow[0];
        return JSON.stringify(
          a ? {...closed, outcome: 'next', actions: [call(a[2])]} : {...closed, outcome: 'blocked'}
        );
      }
      return JSON.stringify({outcome: 'ready', focus: [], sources: [2]});
    },
    async invoke(x) {
      const params = JSON.parse(x.argumentsJson);
      calls.push(params);
      return params.width > 8
        ? {ok: true, truncated: true, data: '切れた資料'}
        : {ok: true, truncated: false, data: '対象を含む資料'};
    }
  });
  assert.deepEqual(calls, [
    {zone: 'U', width: 32},
    {zone: 'U', width: 8}
  ]);
  assert.deepEqual(views[1].readSizing, {probe: [], narrow: [[1, 'width', 8]]});
  assert.equal(views[2].readSizing, undefined);
  assert.equal(receipt.outcome, 'observed');
  assert.equal(receipt.turns, 3);
  assert.equal(receipt.calls, 2);
  assert.equal(receipt.reads, 1);
  assert.equal(receipt.selectedReads, 1);
  assert(!JSON.stringify(collectReadings(events)).includes('切れた資料'));
});
test('先に見た件数を再提案せず、異なる対象の読取は分けます', async () => {
  for (const zone of ['U', 'V']) {
    const seen: ReturnType<typeof parse>[] = [];
    const {receipt} = await run({
      async select({prompt}) {
        const view = parse(prompt);
        seen.push(view);
        if (!view.events.length) return JSON.stringify({plan, outcome: 'next', actions: [call(8, zone)]});
        if (view.events.length === 1) return JSON.stringify({...closed, outcome: 'next', actions: [call(32)]});
        return JSON.stringify({...closed, outcome: 'blocked'});
      },
      async invoke() {
        return {ok: true, data: '断片', truncated: true};
      }
    });
    assert.equal(receipt.calls, 2);
    const ids = seen[2].readSizing?.narrow.map((x: unknown[]) => x[0]) ?? [];
    assert.deepEqual(ids, zone === 'U' ? [1] : [1, 2]);
  }
});
test('自動補完、上書き、再送をせず、不明な引数や失敗、完了済みの読取から件数を提案しません', async () => {
  for (const [width, mode] of [
    [undefined, 'cut'],
    ['40', 'cut'],
    [8, 'failed'],
    [2, 'cut'],
    [56, 'cut'],
    [7, 'whole'],
    [20, 'page']
  ] as const) {
    const seen: ReturnType<typeof parse>[] = [];
    let sent = 0;
    const {receipt} = await run({
      async select({prompt}) {
        const view = parse(prompt);
        seen.push(view);
        return JSON.stringify(
          !view.events.length ? {plan, outcome: 'next', actions: [call(width)]} : {...closed, outcome: 'blocked'}
        );
      },
      readPage: async () => undefined,
      async invoke(action, _, ticket, snapshot) {
        sent++;
        assert(!ticket);
        assert.deepEqual(JSON.parse(action.argumentsJson), JSON.parse(call(width).argumentsJson));
        if (mode === 'failed') return {ok: false, failure: 'arguments'};
        return {
          ok: true,
          data: '候補',
          truncated: mode !== 'whole',
          ...(mode === 'page' ? {page: {snapshot: snapshot!, length: 10}} : {})
        };
      }
    });
    assert.equal(sent, 1);
    assert.equal(receipt.calls, 1);
    assert.equal(seen.length, 2);
    if (mode === 'page') assert.ok(seen[1].events[0].more);
    assert.equal(seen[1].readSizing, undefined);
    assert.notEqual(receipt.outcome, 'observed');
  }
});
test('件数候補に従っても依頼の全範囲を確認したことにはなりません', async () => {
  const {receipt} = await run({
    async select({prompt}) {
      const v = parse(prompt);
      return JSON.stringify(
        !v.events.length
          ? {plan, outcome: 'next', actions: [call(v.readSizing?.probe[0][2])]}
          : {...closed, outcome: 'blocked'}
      );
    },
    async invoke() {
      return {ok: true, data: '照合できない対象', truncated: false};
    }
  });
  assert.equal(receipt.reads, 1);
  assert.equal(receipt.outcome, 'blocked');
  assert.equal(receipt.selectedReads, undefined);
});

test('非表示や取り違えた引数、途中に変更のある観測からの件数提案を避けます', () => {
  const size = {name: tool.name, argument: scope.argument, minimum: scope.minimum, maximum: scope.maximum};
  const first = {
    kind: 'read' as const,
    call: normalize(call(45))!,
    result: {ok: true as const, truncated: true, data: '手がかり'}
  };
  const second = {...first, call: normalize(call(42, 'V'))!};
  const rows = [first.call, second.call];
  assert.deepEqual(planReadSizes([size], [first, second], rows, 1000), {
    probe: [],
    narrow: [
      [1, 'width', 9],
      [2, 'width', 9]
    ]
  });
  for (const mismatch of [
    [{}, second.call],
    [second.call, first.call],
    [first.call, {}]
  ])
    assert.equal(planReadSizes([size], [first, second], mismatch, 1000), undefined);
  assert.equal(planReadSizes([size], [first, {...second, kind: 'change'}], rows, 1000), undefined);
  assert.equal(planReadSizes([size], [first, second], rows, 1), undefined);
  const bad = {...first, call: {...first.call, argumentsJson: '{"width": 4, "width": 12}'}};
  assert.equal(planReadSizes([size], [bad], [bad.call], 1000), undefined);
  const paged = {
    ...first,
    more: {from: 4, length: 12, pages: 2, shortfall: {kind: 'turns' as const, required: 3, available: 2}}
  };
  assert.equal(planReadSizes([size], [paged], [paged.call], 1000), undefined);
});
test('入力範囲を取得後に変更しても提案は変わらず、権限や必須数を候補に合わせません', async () => {
  const range = {...scope};
  const t = {...tool, readIntegerRanges: [range]};
  const offers: ReturnType<typeof parse>[] = [];
  const program = localActions(
    options({
      tools: [t],
      limits: {calls: 1, changes: 0, turns: 2},
      select: async ({prompt}) => {
        offers.push(parse(prompt));
        return JSON.stringify({plan: {...plan, reads: 2}, outcome: 'next', actions: [call(3)]});
      },
      invoke: async () => {
        throw Error('unreachable');
      }
    })
  );
  t.readPageSize = 'zone';
  range.maximum = 7;
  const {receipt} = await runOperations(program, new AbortController().signal);
  assert.equal(offers.length, 1);
  assert.deepEqual(offers[0].readSizing.probe, [['catalog', 'width', 10]]);
  assert.equal(receipt.outcome, 'infeasible');
  assert.equal(receipt.requiredReads, 2);
  assert.equal(receipt.calls, 0);
});
test('数値の上端が大きい場合や隣接する場合も安全な整数範囲を維持します', async () => {
  for (const [minimum, maximum] of [
    [1, 2],
    [Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER],
    [17, Number.MAX_SAFE_INTEGER],
    [411, 719]
  ]) {
    const value = await survey([{...tool, readIntegerRanges: [{argument: 'width', minimum, maximum}]}]);
    const proposed = value.readSizing.probe[0][2];
    assert(Number.isSafeInteger(proposed) && minimum <= proposed && proposed < maximum);
  }
});

test('明示された一度の取得長と、表示済みの完全な一覧で次の区間の件数を見積もります', async () => {
  const directCharacters = 220;
  for (const text of [JSON.stringify([1, 2, 3, 4]), JSON.stringify({rows: [1, 2, 3, 4], stamp: 55})]) {
    const seen: ReturnType<typeof parse>[] = [];
    const {receipt} = await run({
      tools: [{...tool, readPageCharacters: directCharacters}],
      select: async ({prompt}) => {
        const v = parse(prompt);
        seen.push(v);
        return JSON.stringify(
          !v.events.length ? {plan, outcome: 'next', actions: [call(4)]} : {...closed, outcome: 'blocked'}
        );
      },
      invoke: async () => ({ok: true, data: text, truncated: false})
    });
    assert.deepEqual(seen[1].readSizing?.expand, [[1, 'width', 14]]);
    assert.equal(receipt.calls, 1);
    assert.equal(receipt.outcome, 'blocked');
  }
});
test('取得の上限と表示文字数で拡張幅を抑え、引数や原文を欠く場合と件数を照合できない場合は広げません', () => {
  const text = JSON.stringify(['日', '本', '語', '文']);
  const count = {name: 'catalog', argument: 'width', minimum: 2, maximum: 50, characters: Array.from(text).length * 2};
  const event = {
    kind: 'read' as const,
    call: normalize(call(4))!,
    result: {ok: true as const, data: text, truncated: false}
  };
  const row = {...event.call, data: text};
  assert.deepEqual(planReadSizes([count], [event], [row], 1000)?.expand, [[1, 'width', 8]]);
  for (const k of [undefined, 0, NaN, Infinity, 1.8, text.length]) {
    assert.equal(planReadSizes([{...count, characters: k}], [event], [row], 1000), undefined);
  }
  for (const data of ['[]', '[1,2,3]', '[1,2,3,4,5]', '[', 'null', '{"r":[1,2,3,4],"other":[]}', '0', '{}']) {
    assert.equal(
      planReadSizes([count], [{...event, result: {...event.result, data}}], [{...row, data}], 1000),
      undefined
    );
  }
  for (const data of [undefined, text.slice(1), '[1,2,3,4]'])
    assert.equal(planReadSizes([count], [event], [{...row, data}], 1000), undefined);
  const earlier = {...event, call: normalize(call(28))!, result: {...event.result, truncated: true}};
  assert(!planReadSizes([count], [earlier, event], [earlier.call, row], 1000)?.expand);
});

test('幾何平均より小さい件数の公開既定値があれば、その値から始めます', async () => {
  for (const value of [2, 5, 9, 10, 28, 50]) {
    const form = await survey([{...tool, readIntegerRanges: [{...scope, publicDefault: value}]}]);
    assert.deepEqual(form.readSizing.probe, [['catalog', 'width', Math.min(10, value)]]);
    assert.deepEqual(form.readBounds, [['catalog', 'width', 2, 50]]);
    assert.deepEqual(form.readDefaults, [['catalog', 'width', value]]);
  }
});

test('別の引数の既定値、範囲外、継承、アクセサーから件数を作りません', async () => {
  const secondary = {argument: 'size', minimum: 1, maximum: 16, publicDefault: 1};
  const primary = {argument: 'width', minimum: 2, maximum: 50};
  const inherited = Object.assign(Object.create({publicDefault: 3}), primary);
  const accessor = Object.defineProperty({...primary}, 'publicDefault', {
    get() {
      throw Error('getter');
    }
  });
  for (const item of [
    primary,
    inherited,
    accessor,
    ...[1, 51, Number.NaN, Infinity, 2.2, '4', null].map(publicDefault => ({...primary, publicDefault}))
  ]) {
    for (const options of [
      [secondary, item],
      [item, secondary]
    ]) {
      const view = await survey([{...tool, signature: 'width?:integer,size?:int', readIntegerRanges: options}]);
      assert.deepEqual(view.readDefaults, [['catalog', 'size', 1]]);
      assert.deepEqual(view.readSizing.probe, [['catalog', 'width', 10]]);
    }
  }
});

test('初回を抑えたあとに小さな一覧が揃っても直ちにその件数を超える提案をしません', async () => {
  for (const width of [2, 5, 8]) {
    const seen: ReturnType<typeof parse>[] = [];
    const requests: string[] = [];
    const selected = {...tool, readIntegerRanges: [{...scope, publicDefault: 5}], readPageCharacters: 500};
    const {receipt} = await run({
      tools: [selected],
      async select({prompt}) {
        const view = parse(prompt);
        seen.push(view);
        return JSON.stringify(
          !view.events.length ? {plan, outcome: 'next', actions: [call(width)]} : {...closed, outcome: 'blocked'}
        );
      },
      async invoke(q) {
        requests.push(q.argumentsJson);
        return {ok: true, data: JSON.stringify(Array(width).fill('札')), truncated: false};
      }
    });
    assert.equal(receipt.calls, 1);
    assert.deepEqual(JSON.parse(requests[0]), {zone: 'U', width});
    assert.deepEqual(seen[0].readSizing.probe, [['catalog', 'width', 5]]);
    assert.deepEqual(
      seen[1].readSizing?.expand,
      width === 2 ? [[1, 'width', 5]] : width === 5 ? undefined : [[1, 'width', 20]]
    );
  }
});

test('件数を省略した呼出に候補値を挿入せず、結果から指定件数を推測しません', async () => {
  const seen: ReturnType<typeof parse>[] = [];
  const {receipt} = await run({
    tools: [{...tool, readIntegerRanges: [{...scope, publicDefault: 4}], readPageCharacters: 500}],
    async select({prompt}) {
      const view = parse(prompt);
      seen.push(view);
      return JSON.stringify(
        !view.events.length ? {plan, outcome: 'next', actions: [call(undefined)]} : {...closed, outcome: 'blocked'}
      );
    },
    async invoke(q) {
      assert.deepEqual(JSON.parse(q.argumentsJson), {zone: 'U'});
      return {ok: true, data: '[1,2,3,4]', truncated: false};
    }
  });
  assert.equal(receipt.calls, 1);
  assert.equal(receipt.failures, 0);
  assert.equal(seen[1].readSizing, undefined);
});
