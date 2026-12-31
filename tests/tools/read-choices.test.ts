import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';

const read = (n: number) => ({name: 'read', argumentsJson: JSON.stringify({n})});
const stop = {outcome: 'blocked', actions: [], extension: [], focus: [], sources: []};
const next = (n: number) => ({...stop, outcome: 'next', actions: [read(n)]});
const finish = (i: number) => ({...stop, outcome: 'ready', sources: [i]});
type Decide = (names: string[], step: number) => unknown;
async function run(decide: Decide, extra: Partial<LocalActions> = {}) {
  const offers: string[][] = [],
    prompts: string[] = [],
    calls: number[] = [];
  const program = localActions({
    mission: '二つの記録を照合して明示された内容を答えます。',
    plan: {reads: 2, changes: 0, required: []},
    limits: {calls: 4, turns: 4, changes: 0},
    tools: [
      {name: 'read', kind: 'read', signature: 'n'},
      {name: 'describe', kind: 'describe', signature: 'name'}
    ],
    selectReadings: 'required',
    offerRead: 'feasible',
    async select({prompt, format}) {
      const fields = format.json_schema.schema.properties as Record<string, {enum?: string[]}>;
      const names = fields.outcome.enum ?? [];
      offers.push(names);
      prompts.push(prompt);
      return JSON.stringify(decide(names, offers.length));
    },
    async invoke(op) {
      const n = JSON.parse(op.argumentsJson).n;
      calls.push(n);
      return {ok: true, truncated: false, data: n === 1 ? '[]' : '記録' + n};
    },
    ...extra
  });
  const {receipt: r} = await runOperations(program, new AbortController().signal);
  return {r, offers, prompts, calls};
}

test('読取が残る間は完了を提示せず、必要数と出典を確かめた時点で選択肢に戻します', async () => {
  const earliest: Decide = (names, index) =>
    index === 1 ? next(1) : names.includes('ready') ? finish(index - 1) : next(index);
  const original = await run(earliest, {offerRead: undefined});
  assert.equal(original.r.outcome, 'incomplete');
  const current = await run(earliest);
  assert.deepEqual(current.calls, [1, 2]);
  assert.equal(current.r.outcome, 'observed');
  assert.deepEqual(
    current.offers.map(x => x.includes('ready')),
    [false, false, true]
  );
  assert(current.offers.every(x => x.includes('blocked')));
  assert.equal(current.r.selectedReads, 1);
  assert.equal(current.r.turns, 3);
});

test('件数が足りても必須の説明が残れば保留し、最後の判断に必要な枠を残します', async () => {
  const request = {name: 'describe', argumentsJson: '{"name":"read"}'};
  const {r, offers} = await run(
    (_n, i) =>
      [
        next(2),
        {...stop, outcome: 'next', actions: [request]},
        {...finish(1), actions: undefined, extension: undefined}
      ][i - 1],
    {
      plan: {reads: 1, changes: 0, required: ['describe']},
      limits: {calls: 2, turns: 3, changes: 0}
    }
  );
  assert.deepEqual(offers[1], ['next', 'blocked']);
  assert.deepEqual(offers[2], ['ready', 'blocked']);
  assert.equal(r.outcome, 'observed');
});
test('続きのある断片は取得枠が足りるときだけ続きの選択肢を残します', async () => {
  for (const length of [4, 10]) {
    const {offers, r} = await run((_, i) => (i === 1 ? next(2) : stop), {
      plan: {reads: 1, changes: 0, required: []},
      invoke: async (_, __s, ___t, snapshot) => ({
        ok: true,
        data: '断片',
        truncated: true,
        page: {length, snapshot: snapshot!}
      }),
      readPage: async () => assert.fail('提案だけでは続きを取得しません')
    });
    assert.equal(offers[1].includes('more'), length === 4);
    assert(!offers[1].includes('ready'));
    assert(offers[1].includes('review'));
    assert.equal(r.calls, 1);
  }
});
test('失敗と途中切れは根拠にせず、空の処理結果は引数と一緒に見た範囲に限り使えます', async () => {
  for (const kind of ['error', 'blank', 'fragment', 'empty']) {
    const {offers} = await run((_, i) => (i === 1 ? next(1) : stop), {
      plan: {reads: 1, changes: 0, required: []},
      invoke: async () =>
        kind === 'error'
          ? {ok: false}
          : {
              ok: true,
              data: kind === 'blank' ? '  ' : kind === 'empty' ? '[]' : '手がかり',
              truncated: kind === 'fragment'
            }
    });
    assert.equal(offers[1].includes('ready'), kind === 'empty');
    assert.equal(offers[1].includes('review'), kind === 'empty' || kind === 'fragment');
    assert(offers[1].includes('next') && offers[1].includes('blocked'));
  }
});
test('操作を使い切っても再表示でき、見送りと権限の申告は引き続き選べます', async () => {
  const {offers, r} = await run(
    (_, i) =>
      i === 1
        ? next(2)
        : i === 2
          ? {...stop, outcome: 'review', focus: [{index: 1, from: 0, find: ''}]}
          : {...stop, outcome: 'stop_access'},
    {
      plan: {reads: 1, changes: 0, required: []},
      limits: {calls: 1, turns: 4, changes: 0},
      assessReads: 'reasons'
    }
  );
  assert(!offers[1].includes('next'));
  assert(offers[1].includes('review') && offers[1].includes('stop_access') && offers[1].includes('stop_safety'));
  assert.equal(r.readConcern, 'stop_access');
  assert.deepEqual([r.calls, r.turns, r.reviews], [1, 3, 1]);
});
test('提示外の完了を返すコールバックでも未達分を消したり勝手に取得したりしません', async () => {
  const {r, offers, calls} = await run((_, i) => (i === 1 ? next(1) : finish(1)));
  assert(!offers[1].includes('ready'));
  assert.equal(r.outcome, 'incomplete');
  assert.equal(r.reads, 1);
  assert.deepEqual(calls, [1]);
  assert(!r.selectedReads);
});
test('従来の根拠選択と変更計画には調査専用の絞り込みを適用しません', async () => {
  const chooser: Decide = (_, i) => ({
    outcome: i === 1 ? 'next' : 'blocked',
    actions: i === 1 ? [read(1)] : [],
    extension: [],
    focus: [],
    inspection: []
  });
  const writing: Partial<LocalActions> = {
    limits: {calls: 6, turns: 5, changes: 1},
    tools: [
      {name: 'read', kind: 'read', signature: 'n'},
      {name: 'touch', kind: 'change', signature: 'n'}
    ],
    writer: {principal: 'local', approve: () => assert.fail('確認対象なし'), lookup: () => undefined},
    plan: {reads: 1, changes: 1, required: ['touch']}
  };
  for (const opts of [{selectReadings: undefined}, writing]) {
    const before = await run(chooser, {...opts, offerRead: undefined});
    const after = await run(chooser, opts);
    assert.equal(after.offers.length, 2);
    assert.equal(after.r.decision, 'declined');
    assert.deepEqual(after, before);
  }
});

test('元の読取が完了していても原文を見ていなければ、引数と抜粋を再表示してから根拠に選べます', async () => {
  const point = {index: 1, from: 4700, find: '内訳'};
  const {offers, r} = await run(
    (_, i) =>
      i === 1
        ? next(1)
        : i === 2
          ? {...stop, outcome: 'review', focus: [point]}
          : {outcome: 'ready', focus: [point], sources: [1]},
    {
      plan: {reads: 1, changes: 0, required: []},
      limits: {calls: 1, turns: 3, changes: 0},
      invoke: async () => ({ok: true, data: '前'.repeat(4700) + '内訳', truncated: false})
    }
  );
  assert.deepEqual(offers[1], ['blocked', 'review']);
  assert.deepEqual(offers[2], ['ready', 'blocked']);
  assert.equal(r.outcome, 'observed');
  assert.deepEqual([r.calls, r.turns, r.reviews, r.selectedReads], [1, 3, 1, 1]);
});

test('単独サロゲートのある読取を出典にできない場合は、最後の一択でも見送りを残します', async () => {
  const {offers, r} = await run((_, i) => (i === 1 ? next(1) : {outcome: 'blocked', focus: [], sources: []}), {
    plan: {reads: 1, changes: 0, required: []},
    limits: {calls: 1, turns: 2, changes: 0},
    invoke: async () => ({ok: true, data: '末尾\ud83d', truncated: false})
  });
  assert.deepEqual(offers[1], ['blocked']);
  assert.equal(r.decision, 'declined');
  assert.equal(r.calls, 1);
});
