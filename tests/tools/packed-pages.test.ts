import assert from 'node:assert/strict';
import test from 'node:test';
import {runOperations} from '../../src/tools/operations/session.ts';
import {collectReadings} from '../../src/tools/operations/readings.ts';
import type {
  Choice,
  LocalProgram,
  Operation,
  OperationContext,
  PageRequest
} from '../../src/tools/operations/contract.ts';

const read = (id: number, name = 'get') => ({name, argumentsJson: JSON.stringify({id})});
const next = (...actions: Operation[]): Choice => ({kind: 'next', actions});
const done: Choice = {kind: 'ready'};
const first = read(1),
  second = read(2),
  last = read(3, 'other');
const rows = ['🌳東🍁西', '山南川北', '月明水清'];

function fixture(steps: Choice[], data = rows) {
  const contexts: OperationContext[] = [];
  const requests: PageRequest[] = [];
  const snapshots: string[] = [];
  const content = ({argumentsJson}: Operation) => Array.from(data[JSON.parse(argumentsJson).id - 1]);
  const host: LocalProgram = {
    autoPage: 'packed',
    tools: [
      {name: 'get', kind: 'read'},
      {name: 'other', kind: 'read'},
      {name: 'help', kind: 'describe'}
    ],
    limits: {calls: 4, turns: 3, changes: 0},
    plan: {reads: 2, changes: 0, required: ['get']},
    choose: async ctx => {
      contexts.push(ctx);
      return steps.shift() ?? {kind: 'blocked'};
    },
    invoke: async (call, _signal, ticket, snapshot) => {
      if (call.name === 'help') return {ok: true, data: '引数の説明', truncated: false};
      if (ticket || !snapshot) return {ok: false};
      snapshots.push(snapshot);
      const text = content(call);
      return {ok: true, data: text.slice(0, 2).join(''), truncated: true, page: {snapshot, length: text.length}};
    },
    readPage: async req => {
      requests.push(structuredClone(req));
      return {
        ...req,
        data: content(req.call)
          .slice(req.from, req.from + 2)
          .join('')
      };
    }
  };
  const run = () => runOperations(host, new AbortController().signal);
  return {host, contexts, requests, snapshots, run};
}

test('調査の直前の二件を一判断で揃え、各原文・操作数・最後の判断を維持します', async () => {
  for (const mode of [undefined, 'required', 'batch', 'packed'] as const) {
    const {host, contexts, requests, snapshots, run} = fixture([next(first, second), done]);
    host.autoPage = mode;
    const {receipt: r, events} = await run();
    if (mode !== 'packed') {
      assert.deepEqual([r.outcome, r.calls, r.turns, requests.length], ['incomplete', 2, 2, 0]);
      continue;
    }
    assert.deepEqual([r.outcome, r.calls, r.turns, r.reads], ['observed', 4, 3, 2]);
    assert.deepEqual([r.pageCalls, r.pagedReads, r.automaticPageTurns, r.packedPageTurns], [2, 2, 1, 1]);
    assert.equal(contexts.length, 2);
    assert.deepEqual(contexts[1].review, [
      {index: 1, offset: 3},
      {index: 2, offset: 3}
    ]);
    assert.equal(contexts[1].remaining, 0);
    assert.deepEqual(
      requests.map(q => q.snapshot),
      snapshots
    );
    assert.equal(new Set(snapshots).size, 2);
    assert.deepEqual(
      collectReadings(events).pages.map(p => p.text),
      rows.slice(0, 2)
    );
    assert.ok(!snapshots.some(s => JSON.stringify({contexts, r}).includes(s)));
  }
});

test('三ページの範囲で必要な末尾だけを選び、同じ必須名を重複して数えません', async () => {
  for (const required of [['get'], ['get', 'other']]) {
    const {host, requests, run} = fixture([next(first, second, last), done], [rows[0], rows[1], rows[2] + '末尾']);
    host.limits.calls = 6;
    host.plan!.required = required;
    const {receipt: r} = await run();
    const other = required.length === 2;
    assert.deepEqual(
      requests.map(p => p.call),
      other ? [first, last, last] : [first, second]
    );
    assert.deepEqual(
      [r.outcome, r.turns, r.calls, r.reads, r.unavailable?.truncated],
      ['observed', 3, other ? 6 : 5, 2, 1]
    );
  }
});

test('合計三ページまでを一判断とし、四ページをまとめて取りません', async () => {
  for (const more of [false, true]) {
    const {host, requests, run} = fixture(
      [next(first, second, last), done],
      [rows[0], rows[1], rows[2] + (more ? '残' : '')]
    );
    host.limits.calls = 7;
    host.plan!.reads = 3;
    const {receipt: r} = await run();
    assert.deepEqual([r.outcome, requests.length, r.turns], more ? ['incomplete', 0, 2] : ['observed', 3, 3]);
  }
});

test('必要な説明の操作枠と判断枠を別に残し、不足なら自動取得しません', async () => {
  for (const limit of ['fit', 'calls', 'turns']) {
    const {host, requests, run} = fixture([next(first, second), next(read(1, 'help')), done]);
    host.plan!.required.push('help');
    host.limits.calls = limit === 'calls' ? 4 : 5;
    host.limits.turns = limit === 'turns' ? 3 : 4;
    const {receipt: r} = await run();
    if (limit === 'fit') assert.deepEqual([r.outcome, r.calls, r.turns, r.reads], ['observed', 5, 4, 2]);
    else assert.deepEqual([requests.length, r.packedPageTurns], [0, undefined]);
  }
});

test('取り違えを検出したら残りを送らず、成功済みの観測だけを残します', async () => {
  for (const bad of [1, 2]) {
    const {host, requests, snapshots, run} = fixture([next(first, second, last), {kind: 'blocked'}]);
    host.limits = {turns: 5, calls: 8, changes: 0};
    host.plan!.reads = 3;
    const original = host.readPage!;
    host.readPage = async (req, s) => {
      const p = await original(req, s);
      if (p && requests.length === bad) return {...p, snapshot: snapshots[2]};
      return p;
    };
    const {receipt: r, events} = await run();
    assert.deepEqual([r.outcome, r.failures, r.reads, r.calls, r.turns], ['blocked', 1, bad - 1, 3 + bad, 3]);
    assert.equal(requests.length, bad);
    assert.equal(r.packedPageTurns ?? 0, bad - 1);
    assert.deepEqual(
      collectReadings(events).pages.map(p => p.text),
      rows.slice(0, bad - 1)
    );
    assert.ok(!events.some(e => e.more));
  }
});

test('変更を含む計画の検査枠と、従来の末尾ごとの判断を維持します', async () => {
  const {host, requests, run} = fixture([next(first, second), {kind: 'blocked'}]);
  host.plan = {reads: 2, changes: 1, required: ['replace']};
  host.tools = [...host.tools, {name: 'replace', kind: 'change'}];
  host.writer = {principal: 'local', approve: () => undefined, lookup: () => undefined};
  host.limits = {turns: 4, calls: 7, changes: 1};
  const {receipt: r} = await run();
  assert.deepEqual([r.outcome, r.turns, r.calls, r.changes, requests.length], ['blocked', 2, 2, 0, 0]);
});
