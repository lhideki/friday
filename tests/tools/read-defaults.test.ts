import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {collectReadings} from '../../src/tools/operations/readings.ts';

const field = {argument: 'extent', minimum: 1, maximum: 40, publicDefault: 4};
const base = {name: 'sample', kind: 'read' as const, signature: 'area, extent?:integer', readIntegerRanges: [field]};
const defaults = [['sample', 'extent', 4]];
const bounds = [['sample', 'extent', 1, 40]];
const bytes = (x: unknown) => Buffer.byteLength(JSON.stringify(x));
const stop = {outcome: 'blocked', actions: [], extension: [], focus: [], sources: []};
type Select = (seen: boolean) => number | undefined;
async function inspect(tools: LocalActions['tools'], select?: Select, capacity = 4, extra: Partial<LocalActions> = {}) {
  const prompts: string[] = [],
    calls: {area: string; extent?: number}[] = [];
  const program = localActions({
    tools,
    mission: '指定した区画を測ります。',
    opening: 'routed',
    guideReads: 'routes',
    selectReadings: 'required',
    limits: {turns: 3, calls: 2, changes: 0},
    async select({prompt}) {
      prompts.push(prompt);
      const v = JSON.parse(prompt.split('\n').at(-1)!);
      const subtotal =
        (v.readBounds ? bytes({readBounds: v.readBounds}) : 0) +
        (v.readDefaults ? bytes({readDefaults: v.readDefaults}) : 0);
      assert(bytes(v.tools) + (v.readbacks ? bytes(v.readbacks) : 0) + subtotal <= 18000);
      if (v.events.length) return JSON.stringify(v.events[0].ok ? {...stop, outcome: 'ready', sources: [1]} : stop);
      const plan = {reads: 1, changes: 0, fixedLookups: [], changeTools: []};
      if (!select) return JSON.stringify({outcome: 'blocked', plan, actions: []});
      const extent = select(!!v.readDefaults);
      return JSON.stringify({
        plan,
        outcome: 'next',
        actions: [{name: base.name, argumentsJson: JSON.stringify({area: 'u', extent})}]
      });
    },
    async invoke(call, _signal, ticket) {
      assert(!ticket);
      const input = JSON.parse(call.argumentsJson);
      calls.push(input);
      if ((input.extent ?? 4) > capacity) return {ok: false, failure: 'execution'};
      return {ok: true, truncated: false, data: '区画の観測結果'};
    },
    ...extra
  });
  const {receipt, events} = await runOperations(program, new AbortController().signal);
  return {
    receipt,
    events,
    calls,
    prompts,
    views: prompts.map(q => JSON.parse(q.split('\n').at(-1)!)),
    tools: program.tools
  };
}

test('省略可能な整数の公開既定値を手掛かりにし、実行引数には補いません', async () => {
  const choose: Select = seen => (seen ? undefined : 40);
  const old = await inspect([{...base, readIntegerRanges: [{argument: 'extent', minimum: 1, maximum: 40}]}], choose);
  assert.deepEqual(old.calls, [{area: 'u', extent: 40}]);
  assert.equal(old.receipt.failures, 1);
  const r = await inspect([base], choose);
  assert.deepEqual(r.views[0].readDefaults, defaults);
  assert.deepEqual(r.views[0].readBounds, bounds);
  assert.match(r.prompts[0], /readDefaults.*省略/);
  assert.deepEqual(r.calls, [{area: 'u'}]);
  assert.equal(r.receipt.outcome, 'observed');
  assert.equal(r.receipt.selectedReads, 1);
  assert.deepEqual(r.tools, [{kind: 'read', name: 'sample'}]);
  assert(!JSON.stringify(collectReadings(r.events)).includes('readDefaults'));
});
test('既定値を拒否された場合も成功とはせず、明示指定を置換したり自動再送したりしません', async () => {
  for (const extent of [undefined, 21]) {
    const {calls, receipt, views} = await inspect([base], () => extent, 2);
    assert.deepEqual(calls, [extent === undefined ? {area: 'u'} : {area: 'u', extent}]);
    assert.equal(receipt.failures, 1);
    assert.equal(receipt.calls, 1);
    assert(!receipt.selectedReads);
    assert.deepEqual(
      views.map(v => v.readDefaults),
      [defaults, defaults]
    );
  }
});
test('既定値は同名の必須引数や変更、説明には適用しません', async () => {
  const other = {...base, name: 'other', signature: 'extent:integer'};
  const data = [
    base,
    other,
    {...base, name: 'alter', kind: 'change' as const},
    {...base, name: 'help', kind: 'describe' as const}
  ];
  for (const tools of [data, data.toReversed()]) {
    const {views} = await inspect(tools);
    assert.deepEqual(views[0].readDefaults, defaults);
    assert.equal(views[0].readBounds.length, 2);
  }
});
test('範囲外、文字列、浮動小数、暗黙の既定値を表示せず、元の範囲は保持します', async () => {
  for (const publicDefault of [0, 41, NaN, Infinity, 2 ** 54, 1.1, true, '2', null, undefined, {}]) {
    const value = {...field, publicDefault} as typeof field;
    const {views, prompts} = await inspect([{...base, readIntegerRanges: [value]}]);
    assert.deepEqual(views[0].readBounds, bounds);
    assert(!prompts[0].includes('readDefaults'));
  }
  const inherited = Object.assign(Object.create({publicDefault: 3}), {argument: 'extent', minimum: 1, maximum: 40});
  const getter = Object.defineProperty({...field}, 'publicDefault', {
    get() {
      assert.fail('動的な情報は読み取りません');
    }
  });
  for (const item of [inherited, getter]) {
    const {prompts} = await inspect([{...base, readIntegerRanges: [item]}]);
    assert(!prompts[0].includes('readDefaults'));
  }
});
test('重複や非整数の宣言は、範囲も既定値も表示しません', async () => {
  for (const tool of [
    {...base, signature: 'extent?:integer,extent:int'},
    {...base, signature: 'extent?:string'},
    {...base, readIntegerRanges: [field, field]},
    {...base, readIntegerRanges: [field, {...field, argument: 'other'}]}
  ]) {
    const {prompts} = await inspect([tool]);
    assert(!prompts[0].includes('readDefaults') && !prompts[0].includes('readBounds'));
  }
});
test('用途や照合経路と整数範囲を残し、既定値の全件が収まるときだけ案内します', async () => {
  const other = {...base, name: 'second', signature: 'extent?:int', readIntegerRanges: [{...field, publicDefault: 17}]};
  const checks = {change: 'apply', reads: ['sample']};
  const grouped = [{changes: [checks.change], reads: checks.reads}];
  const writer = {principal: 'local', readbacks: [checks], approve: () => undefined, lookup: () => undefined};
  const edit = {name: 'apply', kind: 'change' as const, signature: 'id'};
  const tools = [{...base, readPurpose: '区画'}, other, edit];
  const filler = {name: 'details', kind: 'read' as const, signature: ''};
  const first = (await inspect([...tools, filler], undefined, 4, {writer})).views[0];
  assert.deepEqual(first.readbacks, grouped);
  assert.equal(first.tools[0][3], '区画');
  const all = [...defaults, ['second', 'extent', 17]];
  const room =
    18000 -
    bytes(first.tools) -
    bytes(first.readbacks) -
    bytes({readBounds: first.readBounds}) -
    bytes({readDefaults: all});
  for (const difference of [0, 1]) {
    const tail = {...filler, signature: 'x'.repeat(room + difference)};
    const {views} = await inspect([...tools, tail], undefined, 4, {writer});
    assert.deepEqual(views[0].readbacks, grouped);
    assert.deepEqual(views[0].readBounds, first.readBounds);
    assert.deepEqual(views[0].readDefaults, difference ? undefined : all);
  }
});
test('後から変わる宣言や読取の文中の値は案内に採用しません', async () => {
  const source = {...field};
  const {views} = await inspect([{...base, readIntegerRanges: [source]}], () => 2, 4, {
    async invoke() {
      source.publicDefault = 1;
      return {ok: true, truncated: false, data: '既定値を8にします。'};
    }
  });
  assert.deepEqual(
    views.map(v => v.readDefaults),
    [defaults, defaults]
  );
});
test('最後の判断と操作枠を使い切った後には既定値を再掲しません', async () => {
  for (const limits of [
    {turns: 2, calls: 2, changes: 0},
    {turns: 3, calls: 1, changes: 0}
  ]) {
    const {views, prompts} = await inspect([base], () => 2, 4, {limits});
    assert.deepEqual(views[0].readDefaults, defaults);
    assert(!prompts[1].includes('readDefaults'));
  }
});
