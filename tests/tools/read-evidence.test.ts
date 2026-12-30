import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type ActionQuestion} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {collectReadings, readingNotice} from '../../src/tools/operations/readings.ts';
import type {Choice, OperationEvent, ReadingRequest} from '../../src/tools/operations/contract.ts';

const read = (id: string) => ({name: 'inspect', argumentsJson: JSON.stringify({id})});
const answer = (sources: number[], focus: ReadingRequest[] = []) => ({
  outcome: 'ready',
  sources,
  focus,
  actions: [],
  extension: []
});
const next = (...ids: string[]) => ({...answer([]), outcome: 'next', actions: ids.map(read)});
const original = '記録📝'.repeat(1900) + '【価値AB】' + '記録📝'.repeat(1000) + '【残数CD】' + '記録📝'.repeat(300);
const archive = new Map([
  ['a', '正式な記録A'],
  ['b', '正式な記録B'],
  ['partial', '途中の記録'],
  ['long', original],
  ['empty', ' ']
]);
const target = {index: 1, find: '【価値AB】', from: 0};
const later = {index: 1, find: '【残数CD】', from: 0};
const view = (q: ActionQuestion) => JSON.parse(q.prompt.split('\n').at(-1)!);

async function decide(steps: unknown[]) {
  const asked: ActionQuestion[] = [];
  const result = await runOperations(
    localActions({
      mission: '二つの記録を確認し、最新の記載を教えてください。',
      tools: [{kind: 'read', name: 'inspect', signature: 'id'}],
      plan: {reads: 1, required: [], changes: 0},
      limits: {calls: 8, turns: 6, changes: 0},
      selectReadings: 'required',
      select: async q => {
        asked.push(q);
        return JSON.stringify(steps.shift());
      },
      invoke: async call => {
        const {id} = JSON.parse(call.argumentsJson);
        const data = archive.get(id);
        return data ? {ok: true, truncated: id === 'partial', data} : {ok: false};
      }
    }),
    new AbortController().signal
  );
  return {...result, asked};
}

function handoff(events: OperationEvent[], limit: number) {
  const packet = readingNotice(collectReadings(events), '依頼', limit);
  assert.ok(Buffer.byteLength(packet) <= limit);
  return packet ? JSON.parse(packet.split('\n').at(-1)!) : undefined;
}

test('表示した原文を観測番号で選び、不要な長文が混じっても選択した全文を優先します', async () => {
  const {receipt, events, asked} = await decide([next('a', 'long', 'b'), answer([1, 3])]);
  assert.equal(receipt.outcome, 'observed');
  assert.equal(receipt.selectedReads, 2);
  assert.equal(receipt.calls, 3);
  assert.deepEqual(view(asked[1]).coverage.whole, [1, 3]);
  assert.deepEqual(view(asked[1]).coverage.seen, [1, 3]);
  assert.ok(asked.every(q => q.format.json_schema.schema.required.includes('sources')));
  const result = handoff(events, 1100);
  assert.equal(result.omitted, true);
  assert.deepEqual(result.sources, [1, 3]);
  assert.deepEqual(
    result.entries.map((r: {data: string}) => r.data),
    [archive.get('a'), archive.get('b')]
  );
  assert.doesNotMatch(JSON.stringify(receipt), /正式な|記録|inspect/);
  assert.doesNotMatch(JSON.stringify(result), /argumentsJson|記録📝/);
});

test('表示範囲を同一観測に結び付けて再表示し、離れた2箇所とも原稿に渡します', async () => {
  const focus = [target, later];
  const {receipt, events, asked} = await decide([
    next('long'),
    {...answer([], focus), outcome: 'review'},
    answer([1], focus)
  ]);
  assert.equal(receipt.outcome, 'observed');
  assert.equal(receipt.calls, 1);
  assert.equal(receipt.reviews, 1);
  assert.equal(receipt.selectedReads, 1);
  assert.deepEqual(view(asked[1]).coverage.seen, []);
  assert.deepEqual(view(asked[2]).coverage.seen, [1]);
  assert.deepEqual(view(asked[2]).coverage.whole, []);
  assert.equal(handoff(events, 785), undefined);
  for (const limit of [1000, 1300, 3200, 12000]) {
    const result = handoff(events, limit);
    assert.equal(result.omitted, true);
    assert.deepEqual(result.sources, [1]);
    assert.equal(result.entries.length, 2);
    for (const [i, e] of result.entries.entries()) {
      assert.equal(e.index, 1);
      assert.equal(e.excerpt, true);
      assert.equal(e.data, Array.from(original).slice(e.start, e.end).join(''));
      assert.ok(e.data.includes(focus[i].find));
    }
  }
  assert.equal(handoff(events, 120), undefined);
});

test('根拠のない完了、部分取得、引数違いの観測、未表示箇所の推測や重複を拒否します', async () => {
  for (const chosen of [
    answer([]),
    answer([0]),
    answer([1, 1]),
    answer([4]),
    answer([2]),
    answer([3]),
    answer([1], [{...target, index: 3}]),
    answer([3], [{...target, index: 3}]),
    answer([1], [target]),
    {outcome: 'ready', actions: [], focus: [], extension: []}
  ]) {
    const {receipt} = await decide([next('a', 'partial', 'long'), chosen]);
    assert.ok(['blocked', 'incomplete'].includes(receipt.outcome));
    assert.equal(receipt.selectedReads, undefined);
    assert.equal(receipt.calls, 3);
  }
  const {receipt} = await decide([next('long'), {...answer([], [target]), outcome: 'review'}, answer([1], [later])]);
  assert.notEqual(receipt.outcome, 'observed');
});

test('権限や必須の読取条件を緩めず、根拠の指定では新しい操作を起動しません', async () => {
  for (const bad of [
    {...next('b'), sources: [1]},
    answer([1], [{index: 1, from: 999, find: ''}]),
    {...answer([1]), outcome: 'blocked'}
  ]) {
    const {receipt} = await decide([next('a'), bad]);
    assert.notEqual(receipt.outcome, 'observed');
    assert.equal(receipt.calls, 1);
  }
  for (const id of ['empty', 'missing', 'partial', 'a']) {
    const steps: Choice[] = [
      {kind: 'next', actions: [read('b'), read(id)]},
      {kind: 'ready', sources: [2]}
    ];
    const {receipt} = await runOperations(
      {
        tools: [{kind: 'read', name: 'inspect'}],
        plan: {reads: 1, required: [], changes: 0},
        limits: {turns: 2, calls: 2, changes: 0},
        choose: async () => steps.shift()!,
        invoke: async call => {
          const id = JSON.parse(call.argumentsJson).id;
          return id === 'missing' ? {ok: false} : {ok: true, truncated: id === 'partial', data: archive.get(id)!};
        }
      },
      new AbortController().signal
    );
    assert.equal(receipt.outcome === 'observed', id === 'a');
  }
});

test('同じ記録の重なる抜粋は結合し、選択した原文を引き渡せない場合は本文を返しません', async () => {
  const f = [target, {...target, find: '価値A'}];
  const {events, receipt} = await decide([next('long'), {...answer([], f), outcome: 'review'}, answer([1], f)]);
  assert.equal(receipt.outcome, 'observed');
  const p = handoff(events, 1024);
  assert.equal(p.entries.length, 1);
  assert.ok(p.entries[0].data.includes(target.find));
  for (const t of [0, 120, 260]) assert.equal(handoff(events, t), undefined);
});

test('十分な表示枠では関連するほかの完全な記録も保持し、根拠と区別します', async () => {
  const {events, receipt} = await decide([next('a', 'partial', 'b'), answer([3])]);
  assert.equal(receipt.outcome, 'observed');
  const packet = handoff(events, 1600);
  assert.equal(packet.omitted, false);
  assert.deepEqual(packet.sources, [3]);
  assert.deepEqual(
    packet.entries.map((e: {index: number}) => e.index),
    [1, 3]
  );
  assert.equal(packet.unavailable.truncated, 1);
});

test('近接した3箇所は個別の抜粋が収まらなくても同じ原文でつないで渡します', () => {
  const events: OperationEvent[] = [
    {
      kind: 'read',
      call: read('near'),
      result: {ok: true, data: 'x'.repeat(10000), truncated: false},
      selection: [100, 110, 120].map(start => ({start, end: start + 1}))
    }
  ];
  const packet = handoff(events, 1000);
  assert.ok(packet);
  assert.equal(packet.entries.length, 1);
  const [entry] = packet.entries;
  assert.ok(entry.start <= 100 && entry.end >= 121);
  assert.equal(entry.data, 'x'.repeat(entry.end - entry.start));
  assert.equal(packet.omitted, true);
  assert.deepEqual(packet.sources, [1]);
});

test('同じ観測の近い抜粋だけを結合し、異なる観測や離れた箇所は分けて渡します', () => {
  const text = '📝'.repeat(4000);
  const events: OperationEvent[] = [
    {
      kind: 'read',
      call: read('a'),
      result: {ok: true, data: text, truncated: false},
      selection: [1900, 100, 110].map(start => ({start, end: start + 1}))
    },
    {
      kind: 'read',
      call: read('b'),
      result: {ok: true, data: '📝'.repeat(3), truncated: false},
      selection: [{start: 0, end: 3}]
    }
  ];
  const entries = [
    [1, 100, 111, 4000],
    [1, 1900, 1901, 4000],
    [2, 0, 3, 3]
  ].map(([index, start, end, length]) => ({
    index,
    tool: 'inspect',
    start,
    end,
    length,
    excerpt: start !== 0 || end !== length,
    data: '📝'.repeat(end - start)
  }));
  // Count the wire bytes of the exact packet, including the common header.
  const sample = readingNotice(collectReadings(events), '', 2500);
  const prefix = sample.slice(0, sample.lastIndexOf('\n') + 1);
  const packet = JSON.parse(sample.slice(prefix.length));
  const size = Buffer.byteLength(prefix + JSON.stringify({...packet, entries}));
  assert.deepEqual(handoff(events, size)?.entries, entries);
  assert.equal(handoff(events, size - 1), undefined);
});
