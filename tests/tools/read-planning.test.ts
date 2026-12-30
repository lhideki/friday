import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';

const note = '項目番号は id に整数で指定します。';
const item = (name: string, id: number) => ({name, argumentsJson: JSON.stringify({id})});
const choose = (outcome: string, actions: ReturnType<typeof item>[] = []) =>
  JSON.stringify({outcome, actions, extension: [], focus: []});
const read = (name: string, readHelp = note) => ({kind: 'read' as const, name, readHelp, signature: 'id'});
const plan = {reads: 2, changes: 0, required: ['east', 'west']};

async function example(select: LocalActions['select'], options: Partial<LocalActions> = {}) {
  const calls: string[] = [];
  const host = localActions({
    mission: '両拠点の項目番号 18 の残数を確認してください。',
    plan,
    guideReads: 'pending',
    tools: [
      read('east'),
      read('west'),
      read('other', 'unrelated'),
      {kind: 'change', name: 'edit', signature: 'id', readHelp: 'write-private'},
      {kind: 'describe', name: 'details', signature: 'name', readHelp: 'details-private'}
    ],
    limits: {calls: 2, turns: 2, changes: 1},
    select,
    invoke: async call => {
      calls.push(call.name);
      return {ok: true, data: '残数3', truncated: false};
    },
    ...options
  });
  const {receipt} = await runOperations(host, new AbortController().signal);
  return {receipt, calls};
}
const view = (prompt: string) => JSON.parse(prompt.split('\n').at(-1)!);

test('未達の必須読取を説明し、最後の判断を残して独立した2件を取得できます', async () => {
  const {receipt, calls} = await example(async ({prompt}) => {
    const {coverage, readOptions} = view(prompt);
    assert.doesNotMatch(prompt, /write-private|details-private|unrelated/);
    if (coverage.minimumMet) {
      assert.equal(readOptions, undefined);
      assert.equal(coverage.dueNow, 0);
      return choose('ready');
    }
    if (coverage.dueNow !== 2 || !readOptions) return choose('blocked');
    assert.deepEqual(
      readOptions,
      ['east', 'west'].map(name => ({name, readHelp: note}))
    );
    return choose(
      'next',
      readOptions.map((o: {name: string}) => item(o.name, 18))
    );
  });
  assert.deepEqual(calls, ['east', 'west']);
  assert.deepEqual([receipt.reads, receipt.calls, receipt.turns, receipt.outcome], [2, 2, 2, 'observed']);
});

test('不足する回数と機能名を二重計上せず、必須の説明も含めて次の取得数を計算します', async () => {
  const due: number[] = [];
  const {receipt} = await example(
    async ({prompt}) => {
      const {coverage, readOptions} = view(prompt);
      due.push(coverage.dueNow);
      if (due.length === 1) {
        assert.deepEqual(
          readOptions?.map((x: {name: string}) => x.name),
          ['east', 'west']
        );
        return choose('next', [item('east', 18), item('details', 18)]);
      }
      if (due.length === 2) {
        assert.deepEqual(
          readOptions?.map((x: {name: string}) => x.name),
          ['west']
        );
        return choose('next', [item('west', 18), item('east', 19), item('west', 19)]);
      }
      return choose('ready');
    },
    {plan: {...plan, reads: 4, required: ['details', 'east', 'west']}, limits: {calls: 5, turns: 3, changes: 0}}
  );
  assert.deepEqual(due, [2, 3, 0]);
  assert.equal(receipt.outcome, 'observed');
});

test('説明の先出しは明示指定に限り、省略や不適切な説明で操作を増やしません', async () => {
  for (const options of [
    {guideReads: undefined},
    {tools: [read('east', 'あ'.repeat(342)), read('west', '\ud800')]},
    {plan: {reads: 2, changes: 0, required: []}}
  ]) {
    const {receipt} = await example(async ({prompt}) => {
      assert.equal(view(prompt).readOptions, undefined);
      assert.equal(view(prompt).coverage.dueNow, 2);
      return choose('blocked');
    }, options);
    assert.equal(receipt.calls, 0);
  }
});

test('必須読取の説明は上限内の3件までで、未達のものだけを表示します', async () => {
  const keys = ['a', 'b', 'c', 'd'];
  for (const text of ['入力例', '"\\'.repeat(425)]) {
    const {receipt} = await example(
      async ({prompt}) => {
        const {readOptions} = view(prompt);
        assert.deepEqual(
          readOptions,
          keys.slice(0, text.length > 10 ? 1 : 3).map(name => ({name, readHelp: text}))
        );
        assert.ok(Buffer.byteLength(JSON.stringify({readOptions})) <= 1800);
        return choose('blocked');
      },
      {
        plan: {reads: 4, changes: 0, required: keys},
        tools: keys.map(k => read(k, text)),
        limits: {calls: 4, turns: 4, changes: 0}
      }
    );
    assert.equal(receipt.calls, 0);
  }
});

test('事前の説明は新しい原文や元の引数を押し出しません', async () => {
  const source = '事'.repeat(4100);
  const {receipt} = await example(
    async ({prompt}) => {
      const {events, readOptions} = view(prompt);
      if (!events.length) return choose('next', [item('east', 18)]);
      assert.equal(events[0].data, source);
      assert.equal(events[0].argumentsJson, item('east', 18).argumentsJson);
      assert.equal(readOptions, undefined);
      return choose('blocked');
    },
    {
      tools: [read('east'), read('west', '例'.repeat(200))],
      limits: {calls: 3, turns: 3, changes: 0},
      invoke: async () => ({ok: true, truncated: false, data: source})
    }
  );
  assert.equal(receipt.calls, 1);
});

test('分類を示した失敗の説明を重複させず、取得が進まない場合は不足分を見直します', async () => {
  const {receipt} = await example(
    async ({prompt}) => {
      const {events, readOptions, coverage} = view(prompt);
      if (!events.length) return choose('next', [item('east', 18)]);
      assert.equal(events[0].readHelp, note);
      assert.deepEqual(readOptions, [{name: 'west', readHelp: note}]);
      assert.equal(coverage.dueNow, 2);
      return choose('blocked');
    },
    {limits: {calls: 3, turns: 3, changes: 0}, invoke: async () => ({ok: false, failure: 'execution'})}
  );
  assert.deepEqual([receipt.calls, receipt.failures, receipt.reads], [1, 1, 0]);
});
