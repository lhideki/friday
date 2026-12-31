import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {collectReadings, readingNotice} from '../../src/tools/operations/readings.ts';
import type {PageRequest} from '../../src/tools/operations/contract.ts';

const call = (id: number) => ({name: 'inspect', argumentsJson: JSON.stringify({id})});
const next = (...ids: number[]) => ({outcome: 'next', actions: ids.map(call), focus: [], extension: [], sources: []});
const stop = {outcome: 'blocked', actions: [], focus: [], extension: [], sources: []};
const final = {...stop, outcome: 'ready', sources: [2, 3, 4]};
type Options = {
  limits?: Partial<LocalActions['limits']>;
  host?: Partial<LocalActions>;
  planned?: number;
  lengths?: number[];
  amend?: (page: PageRequest & {data: string}, i: number) => (PageRequest & {data: string}) | undefined;
};
async function check(steps: unknown[], opts: Options = {}) {
  const inputs: string[] = [];
  const dispatched: number[] = [];
  const tails: PageRequest[] = [];
  const labels = ['共通', '北側', '南側', '東側', '西側'];
  const host: LocalActions = {
    mission: '最初の記録に関連する記録を調べ、確認できた事実をまとめます。',
    tools: [
      {name: 'inspect', kind: 'read', signature: 'id'},
      {name: 'help', kind: 'describe', signature: 'id'}
    ],
    selectReadings: 'required',
    plan: {reads: opts.planned ?? 1, changes: 0, required: ['inspect']},
    autoPage: 'packed',
    additionalPages: 'together',
    limits: {calls: 7, turns: 4, changes: 0, ...opts.limits},
    invoke: async (request, _, ticket, snapshot) => {
      const id = Number(JSON.parse(request.argumentsJson).id);
      dispatched.push(id);
      if (ticket || !snapshot) return {ok: false};
      const n = opts.lengths?.[id] ?? (id === 0 ? 0 : 1);
      const data = labels[id] + '🌸';
      if (n === -1) return {ok: false};
      if (n === -2) return {ok: true, data, truncated: true};
      if (!n) return {ok: true, data, truncated: false};
      return {ok: true, data, truncated: true, page: {snapshot, length: 3 + 3 * n}};
    },
    readPage: async q => {
      tails.push(structuredClone(q));
      const id = JSON.parse(q.call.argumentsJson).id;
      const page = {...q, data: '完' + String(id) + '⭐'};
      return opts.amend ? opts.amend(page, tails.length) : page;
    },
    select: async q => {
      inputs.push(q.prompt);
      return JSON.stringify(steps.shift() ?? stop);
    },
    ...opts.host
  };
  const result = await runOperations(localActions(host), new AbortController().signal);
  return {...result, inputs, dispatched, tails};
}

test('必須の調査後に選んだ三件は同じ観測の続きを一判断で取り切り、最後は担当が根拠を選びます', async () => {
  const {receipt: r, events, inputs, dispatched, tails} = await check([next(0), next(1, 2, 3), final]);
  assert.deepEqual([r.outcome, r.calls, r.turns, r.reads, r.selectedReads], ['observed', 7, 4, 4, 3]);
  assert.deepEqual(
    [r.additionalPageTurns, r.automaticPageTurns, r.packedPageTurns, r.pageCalls, r.pagedReads],
    [1, 1, 1, 3, 3]
  );
  assert.deepEqual(dispatched, [0, 1, 2, 3]);
  assert.deepEqual(
    tails.map(p => p.call),
    [call(1), call(2), call(3)]
  );
  assert.equal(new Set(tails.map(t => t.snapshot)).size, 3);
  assert.ok(tails.every(t => t.from === 3 && !inputs.join('').includes(t.snapshot)));
  assert.equal(inputs.length, 3);
  const packet = readingNotice(collectReadings(events), '', 2000);
  assert.deepEqual(JSON.parse(packet.split('\n').at(-1)!).sources, [2, 3, 4]);
  for (const text of ['北側🌸完1⭐', '南側🌸完2⭐', '東側🌸完3⭐']) assert.ok(packet.includes(text));
});

test('二件の合計が三ページなら取得回数と読取数を分け、取得だけでは達成としません', async () => {
  const {receipt: r, tails} = await check([next(0), next(1, 2), stop], {lengths: [0, 2, 1], limits: {calls: 6}});
  assert.deepEqual(
    [r.outcome, r.calls, r.turns, r.reads, r.additionalPageTurns, r.selectedReads],
    ['blocked', 6, 4, 3, 1, undefined]
  );
  assert.deepEqual(
    tails.map(p => p.from),
    [3, 6, 3]
  );
});

test('続きの開始前に全件の必要操作と最後の判断を確保します', async () => {
  for (const opts of [{limits: {calls: 6}}, {limits: {turns: 3}}, {lengths: [0, 2, 1, 1], limits: {calls: 8}}]) {
    const {receipt: r, tails} = await check([next(0), next(1, 2, 3), stop], opts);
    assert.deepEqual(
      [r.outcome, r.calls, r.turns, tails.length, r.additionalPageTurns],
      ['blocked', 4, 3, 0, undefined]
    );
  }
});

test('明示の指定と packed の両方が必要です。既存の手動選択を維持します', async () => {
  for (const host of [{additionalPages: undefined}, {autoPage: undefined}, {autoPage: 'batch'}] as const) {
    const {receipt: r, tails} = await check([next(0), next(1, 2, 3), stop], {host});
    assert.deepEqual([r.calls, r.turns, tails.length, r.additionalPageTurns], [4, 3, 0, undefined]);
  }
  const more = {...stop, outcome: 'more', focus: [2, 3].map(index => ({index, from: 3, find: ''}))};
  const {receipt: r} = await check([next(0), next(1, 2, 3), more, {...final, sources: [2, 3]}], {limits: {calls: 6}});
  assert.deepEqual([r.outcome, r.calls, r.manualPageGroups, r.additionalPageTurns], ['observed', 6, 1, undefined]);
});

test('1件だけ、重複を除いた組、失敗、完全な応答、取得不能な部分結果に対して一部だけ自動取得しません', async () => {
  for (const ids of [[1], [1, 2, 1], [1, 2, 0]]) {
    const {tails} = await check([next(0), next(...ids), stop]);
    assert.deepEqual(tails, []);
  }
  const mixed = next(1, 2, 3);
  mixed.actions[1].name = 'help';
  assert.deepEqual((await check([next(0), mixed, stop])).tails, []);
  for (const n of [-1, -2, 0]) {
    const {tails} = await check([next(0), next(1, 2, 3), stop], {lengths: [0, 1, n, 1]});
    assert.deepEqual(tails, []);
  }
});

test('以前の読取の続きが残るときは別の組を自動的に優先しません', async () => {
  const {receipt: r, tails} = await check([next(0), next(1), next(2, 3), stop], {limits: {turns: 5, calls: 8}});
  assert.deepEqual([r.calls, r.turns, r.additionalPageTurns, tails.length], [4, 4, undefined, 0]);
});

test('対象、観測、位置、長さが途中で変わればそこで新しいページの取得を止めます', async () => {
  for (const apply of [{snapshot: 'other'}, {from: 4}, {length: 8}, {call: call(4)}, {data: '短い'}, undefined]) {
    for (const at of [1, 2]) {
      const {receipt: r, tails} = await check([next(0), next(1, 2, 3), final], {
        amend: (p, i) => (i !== at ? p : apply ? {...p, ...apply} : undefined)
      });
      assert.deepEqual(
        [r.calls, r.additionalPageTurns, r.failures, r.pagedReads, tails.length],
        [4 + at, 1, 1, at - 1, at]
      );
      assert.notEqual(r.outcome, 'observed');
      assert.equal(r.selectedReads, undefined);
    }
  }
});

test('最低数を満たすための取得を追加分に数えず、途中で最低数を満たしても他を取りません', async () => {
  const {receipt: r, tails} = await check([next(0), next(1, 2, 3), stop], {planned: 2, limits: {turns: 5}});
  assert.deepEqual(
    [r.calls, r.turns, r.automaticPageTurns, r.additionalPageTurns, tails.length],
    [5, 4, 1, undefined, 1]
  );
});

test('十分な余裕があっても別の読取の再送や取得済みの対象への補完はしません', async () => {
  const {
    receipt: r,
    tails,
    dispatched
  } = await check([next(0), next(1, 2), next(3, 4), stop], {limits: {turns: 6, calls: 12}});
  assert.deepEqual([r.turns, r.calls, r.additionalPageTurns, r.reads], [6, 9, 2, 5]);
  assert.deepEqual(
    tails.map(t => t.call),
    [1, 2, 3, 4].map(call)
  );
  assert.deepEqual(dispatched, [0, 1, 2, 3, 4]);
});
