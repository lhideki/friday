import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions} from '../../src/agents/local-actions.ts';
import type {LocalProgram, PageRequest, Operation, Choice} from '../../src/tools/operations/contract.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {collectReadings, readingNotice} from '../../src/tools/operations/readings.ts';

const read = {name: 'inspect', argumentsJson: '{"id":2}'};
const write = {name: 'apply', argumentsJson: '{"id":2}'};
const plan = {reads: 1, changes: 0, required: [read.name]};
const signal = () => new AbortController().signal;
const next = (...actions: Operation[]): Choice => ({kind: 'next', actions});
const more = (from: number, index = 1): Choice => ({kind: 'more', index, from});
const done: Choice = {kind: 'ready'};
const text = 'α🐦丙丁次頁終端';
const part = (s: string, start: number, width: number) =>
  Array.from(s)
    .slice(start, start + width)
    .join('');
function fixture(steps: Choice[], body = text, width = 3) {
  const requests: PageRequest[] = [];
  const snapshots: string[] = [];
  const views: string[] = [];
  let calls = 0;
  const host: LocalProgram = {
    limits: {turns: 8, calls: 16, changes: 1},
    plan,
    tools: [
      {name: read.name, kind: 'read'},
      {name: write.name, kind: 'change'},
      {name: 'guide', kind: 'describe'}
    ],
    invoke: async (_, __, ticket, snapshot) => {
      calls++;
      if (ticket || !snapshot) return {ok: false};
      snapshots.push(snapshot);
      return {ok: true, truncated: true, data: part(body, 0, width), page: {snapshot, length: Array.from(body).length}};
    },
    readPage: async request => {
      requests.push(structuredClone(request));
      return {...request, data: part(body, request.from, width)};
    },
    choose: async context => {
      views.push(JSON.stringify(context));
      return steps.shift() ?? {kind: 'blocked'};
    }
  };
  return {host, requests, snapshots, views, calls: () => calls, run: () => runOperations(host, signal())};
}

test('同じ観測だけを連結し、続きの操作を計上して末尾到達時だけ前提を満たします', async () => {
  const {requests, snapshots, views, calls, run} = fixture([next(read), more(3), done]);
  const {receipt, events} = await run();
  assert.equal(receipt.outcome, 'observed');
  assert.equal(receipt.reads, 1);
  assert.equal(receipt.calls, 3);
  assert.equal(receipt.pageCalls, 2);
  assert.equal(receipt.pagedReads, 1);
  assert.equal(receipt.turns, 3);
  assert.equal(calls(), 1);
  assert.deepEqual(JSON.parse(views[1]).events[0].more, {from: 3, length: 8, pages: 2});
  assert.equal(JSON.parse(views[1]).pendingReads, 1);
  assert.equal(JSON.parse(views[2]).pendingReads, 0);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {kind: 'read', call: read, result: {ok: true, data: text, truncated: false}});
  assert.deepEqual(
    requests.map(x => x.from),
    [3, 6]
  );
  assert.ok(requests.every(x => x.snapshot === snapshots[0] && x.call.argumentsJson === read.argumentsJson));
  assert.ok(!JSON.stringify([views, receipt, events]).includes(snapshots[0]));
  assert.equal(collectReadings(events).pages[0].text, text);
});

test('続きを取得しない部分結果と別の完全な読取を混ぜません', async () => {
  const other = {...read, argumentsJson: '{"id":3}'};
  const {run, requests, snapshots} = fixture([next(read, other), more(3, 2), done]);
  const {receipt, events} = await run();
  assert.equal(receipt.outcome, 'observed');
  assert.equal(receipt.reads, 1);
  assert.equal(receipt.unavailable?.truncated, 1);
  assert.ok(snapshots[1] && snapshots[0] !== snapshots[1]);
  assert.ok(requests.every(q => q.snapshot === snapshots[1] && q.call.argumentsJson === other.argumentsJson));
  assert.deepEqual(
    collectReadings(events).pages.map(p => p.index),
    [2]
  );
  assert.ok(events.every(e => !e.more));
});

test('時点、対象、引数、長さ、位置や文字境界が異なる続きは破棄し再送しません', async () => {
  for (const mismatch of [
    {snapshot: 'another'},
    {call: write},
    {call: {...read, argumentsJson: '{"id":3}'}},
    {from: 0},
    {from: 6},
    {length: 7},
    {data: ''},
    {data: 'xy'},
    {data: 'extra'},
    {data: 'x\ud800y'},
    {extra: true}
  ]) {
    const {host, run} = fixture([next(read), more(3), more(3), done]);
    let calls = 0;
    host.readPage = async q => {
      calls++;
      return {...q, data: 'xyz', ...mismatch};
    };
    const {receipt, events} = await run();
    assert.equal(receipt.outcome, 'denied');
    assert.equal(receipt.calls, 2);
    assert.equal(calls, 1);
    assert.equal(receipt.failures, 1);
    assert.equal(receipt.reads, 0);
    assert.equal(receipt.pagedReads, 0);
    assert.equal(receipt.unavailable?.truncated, 1);
    assert.deepEqual(collectReadings(events).pages, []);
    assert.deepEqual(events[0].result, {ok: true, data: part(text, 0, 3), truncated: true});
  }
});

test('無効な参照・過大な総量・異なる開始地点・説明や照合の続きは受け付けません', async () => {
  for (const scenario of ['stale', 'tooLong', 'past', 'noHost', 'badStart', 'short', 'description', 'otherIndex']) {
    const {host, run, requests} = fixture([
      next(scenario === 'description' ? {...read, name: 'guide'} : read),
      more(scenario === 'badStart' ? 4 : 3, scenario === 'otherIndex' ? 2 : 1),
      done
    ]);
    if (scenario === 'noHost') delete host.readPage;
    host.invoke = async (_, __, ___, snapshot) => ({
      ok: true,
      truncated: true,
      data: part(text, 0, 3),
      page: {
        snapshot: scenario === 'stale' ? 'wrong' : (snapshot ?? 'missing'),
        length: scenario === 'tooLong' ? 16001 : scenario === 'past' ? 16000 : scenario === 'short' ? 3 : 8
      }
    });
    const {receipt} = await run();
    assert.equal(receipt.outcome, 'denied');
    assert.equal(receipt.reads, 0);
    assert.equal(requests.length, 0);
  }
});

test('対象の変更を始めたら以前の続きは無効にし、前後検査の途中切れも補いません', async () => {
  for (const truncated of [true, false]) {
    const {host, run, requests} = fixture([next(read), next(write), more(3), done]);
    host.plan = {reads: 0, changes: 1, required: [write.name]};
    host.writer = {
      principal: 'local',
      approve: () => ({target: 'x', mode: 'ensure', read, matches: () => true}),
      lookup: () => undefined
    };
    const initial = host.invoke;
    host.invoke = async (call, s, ticket, snapshot) =>
      snapshot ? initial(call, s, ticket, snapshot) : {ok: true, data: 'ok', truncated};
    const {receipt} = await run();
    assert.equal(receipt.outcome, truncated ? 'unknown' : 'denied');
    assert.equal(receipt.changes, 0);
    assert.equal(receipt.already, truncated ? 0 : 1);
    assert.equal(requests.length, 0);
  }
});

test('同一の続きは1判断3ページまでとし、要求可能な位置だけを進めます', async () => {
  const body = text.repeat(3);
  const {host, requests, views, run} = fixture([next(read), more(3), more(12), more(21), done], body);
  host.limits.calls = 8;
  host.limits.turns = 5;
  const {receipt, events} = await run();
  assert.equal(receipt.outcome, 'observed');
  assert.equal(receipt.calls, 8);
  assert.equal(receipt.turns, 5);
  assert.deepEqual(
    requests.map(q => q.from),
    [3, 6, 9, 12, 15, 18, 21]
  );
  assert.deepEqual(
    views.slice(1, -1).map(t => JSON.parse(t).events[0].more.pages),
    [7, 4, 1]
  );
  assert.equal(collectReadings(events).pages[0].text, body);
});

test('末尾に届く見込みと変更前後・最終照合の枠を確保できなければ追加取得前に停止します', async () => {
  for (const kind of ['calls', 'turns']) {
    const {host, run, requests} = fixture([next(read), more(3)], text.repeat(2));
    host.plan = {reads: 1, changes: 1, required: [read.name, write.name]};
    host.writer = {principal: 'local', approve: () => undefined, lookup: () => undefined};
    if (kind === 'calls') host.limits.calls = 8;
    else host.limits.turns = 4;
    const {receipt} = await run();
    assert.equal(receipt.outcome, 'infeasible');
    assert.equal(receipt.calls, 1);
    assert.equal(receipt.shortfall?.kind, kind);
    assert.equal(receipt.changes, 0);
    assert.equal(requests.length, 0);
  }
});

test('続きの取得中に停止した場合は次ページを呼び出しません', async () => {
  const {host} = fixture([next(read), more(3), done]);
  const stop = new AbortController();
  let pages = 0;
  host.readPage = async q => {
    pages++;
    stop.abort();
    return {...q, data: part(text, q.from, 3)};
  };
  await assert.rejects(runOperations(host, stop.signal), {name: 'AbortError'});
  assert.equal(pages, 1);
});

test('長い日本語の原文を同じ引数で複数ページ取得し、入力枠内で指定箇所を回答担当に渡します', async () => {
  const marker = '照合印は緑です';
  const body = '依頼の参考になる記録🐦。'.repeat(800) + marker + '。付記'.repeat(50);
  const width = 2400;
  const views: string[] = [];
  const questions: LocalActions = {
    mission: '記録の照合印を確認してください。',
    tools: [{name: 'inspect', kind: 'read', signature: 'id'}],
    opening: 'compact',
    limits: {calls: 6, turns: 6, changes: 0},
    async select({prompt, format}) {
      views.push(prompt);
      const {events} = JSON.parse(prompt.split('\n').at(-1)!);
      assert.ok(Buffer.byteLength(JSON.stringify(events)) <= 12600);
      if (!events.length) return JSON.stringify({outcome: 'next', plan, actions: [read]});
      const [{more, argumentsJson, window, truncated}] = events;
      assert.equal(argumentsJson, read.argumentsJson);
      assert.equal(JSON.stringify(format).includes('"more"'), !!more);
      if (!more) {
        assert.equal(truncated, false);
        assert.ok(window.data.includes(marker));
      }
      return JSON.stringify({
        outcome: more ? 'more' : 'ready',
        actions: [],
        inspection: [],
        extension: [],
        focus: [{index: 1, from: more?.from ?? 0, find: more ? '' : marker}]
      });
    },
    async invoke(call, _, ticket, snapshot) {
      assert.ok(snapshot && !ticket);
      assert.deepEqual(call, read);
      return {ok: true, truncated: true, data: part(body, 0, width), page: {snapshot, length: Array.from(body).length}};
    },
    async readPage(q) {
      return {...q, data: part(body, q.from, width)};
    }
  };
  const {receipt, events} = await runOperations(localActions(questions), signal());
  assert.equal(receipt.outcome, 'observed');
  assert.equal(receipt.calls, Math.ceil(Array.from(body).length / width));
  assert.equal(receipt.reads, 1);
  const packet = readingNotice(collectReadings(events), questions.mission, 1100);
  assert.ok(packet.includes(marker) && Buffer.byteLength(packet) <= 1100);
  assert.equal(JSON.parse(packet.split('\n').at(-1)!).entries[0].excerpt, true);
  assert.doesNotMatch(packet, /argumentsJson/);
  assert.ok(views.length >= 3);
});

test('続きが枠に収まらないとき、追加ページを新しい情報取得と二重に数えません', async () => {
  const {host, run} = fixture([next(read), more(3)]);
  host.limits.calls = 2;
  const {receipt} = await run();
  assert.deepEqual(receipt.shortfall, {kind: 'calls', required: 2, available: 1});
  assert.deepEqual(receipt.demand, {
    hostLimit: 2,
    sessionLimit: 16,
    information: 0,
    changes: 0,
    stateChecks: 0,
    rechecks: 0,
    preparation: 0,
    pages: 2
  });
  assert.equal(receipt.calls, 1);
});
