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

test('自動取得はホストの明示時だけ有効にし、ページを判断枠と操作枠の両方に計上します', async () => {
  for (const enabled of [false, true]) {
    const body = text.repeat(3);
    const {host, run, requests, calls, views, snapshots} = fixture([next(read), done], body);
    if (enabled) host.autoPage = 'required';
    host.limits = {calls: 8, turns: 5, changes: 0};
    const {events, receipt} = await run();
    assert.equal(calls(), 1);
    assert.equal(views.length, 2);
    assert.equal(receipt.outcome, enabled ? 'observed' : 'incomplete');
    assert.equal(receipt.turns, enabled ? 5 : 2);
    assert.equal(receipt.automaticPageTurns, enabled ? 3 : undefined);
    assert.equal(requests.length, enabled ? 7 : 0);
    assert.equal(receipt.calls, requests.length + 1);
    assert.equal(receipt.reads, enabled ? 1 : 0);
    assert.equal(receipt.pagedReads, enabled ? 1 : undefined);
    if (enabled) {
      assert.equal(collectReadings(events).pages[0].text, body);
      assert.deepEqual(
        requests.map(q => q.from),
        [3, 6, 9, 12, 15, 18, 21]
      );
      assert.ok(requests.every(q => q.snapshot === snapshots[0]));
    }
    assert.ok(!JSON.stringify([receipt, views, events]).includes(snapshots[0]));
  }
});

test('自動取得は新しい読取のうち前提を満たす候補を1件だけ選び、別の対象を連結しません', async () => {
  const auxiliary = {name: 'list', argumentsJson: '{}'};
  const other = {...read, argumentsJson: '{"id":3}'};
  const {host, run, requests, snapshots, views} = fixture([next(auxiliary, read, other), done]);
  host.autoPage = 'required';
  host.tools = [...host.tools, {name: auxiliary.name, kind: 'read'}];
  // More than one complete read is still required after the first recovery.
  host.plan = {...plan, reads: 2};
  const {receipt, events} = await run();
  assert.equal(receipt.outcome, 'incomplete');
  assert.equal(receipt.calls, 5);
  assert.equal(receipt.automaticPageTurns, 1);
  assert.deepEqual(
    collectReadings(events).pages.map(p => p.index),
    [2]
  );
  assert.ok(requests.every(q => q.snapshot === snapshots[1] && q.call.argumentsJson === read.argumentsJson));
  const state = JSON.parse(views[1]);
  assert.equal(state.pendingReads, 1);
  assert.deepEqual(state.pendingRequired, []);
  assert.deepEqual(
    state.events.map((e: {more?: unknown}) => !!e.more),
    [true, false, true]
  );
});

test('自動取得は同じ前提を満たす場合に短い残りを優先し、必須数の充足後は追加しません', async () => {
  const other = {...read, argumentsJson: '{"id":3}'};
  const third = {...read, argumentsJson: '{"id":4}'};
  const {host, run, requests} = fixture([next(read, other), next(third), done]);
  host.autoPage = 'required';
  host.invoke = async (op, _, __, snapshot) => ({
    ok: true,
    truncated: true,
    data: part(text, 0, 3),
    page: {snapshot: snapshot!, length: op.argumentsJson === read.argumentsJson ? 14 : 8}
  });
  const {receipt, events} = await run();
  assert.equal(receipt.outcome, 'observed');
  assert.equal(receipt.calls, 5);
  assert.equal(receipt.pagedReads, 1);
  assert.deepEqual(
    requests.map(q => q.call.argumentsJson),
    [other.argumentsJson, other.argumentsJson]
  );
  assert.deepEqual(
    collectReadings(events).pages.map(p => p.index),
    [2]
  );
});

test('自動取得は残りの必須読取、事前照合、全変更の検査、最終判断の枠を維持します', async () => {
  for (const delta of ['calls', 'turns', 'exact']) {
    const {host, run, requests} = fixture([next(read), {kind: 'blocked'}]);
    host.autoPage = 'required';
    host.plan = {reads: 2, changes: 2, required: [read.name, write.name, 'guide']};
    host.writer = {principal: 'local', preflight: 'all', approve: () => undefined, lookup: () => undefined};
    // One initial call, two pages, one further read and description,
    // seven change/check calls and a separate preparation probe.
    host.limits = {calls: delta === 'calls' ? 12 : 13, turns: delta === 'turns' ? 5 : 6, changes: 2};
    const {receipt} = await run();
    assert.equal(requests.length, delta === 'exact' ? 2 : 0);
    assert.equal(receipt.calls, delta === 'exact' ? 3 : 1);
    assert.equal(receipt.changes, 0);
    assert.equal(receipt.outcome, 'blocked');
  }
});

test('自動取得で枠が足りない場合は部分取得を増やさず範囲を絞る選択を残します', async () => {
  const narrow = {...read, argumentsJson: '{"id":2,"size":1}'};
  for (const limit of ['turns', 'calls']) {
    const {host, run, requests, views} = fixture([next(read), next(narrow), done], text.repeat(2));
    host.autoPage = 'required';
    host.limits = {calls: limit === 'calls' ? 5 : 6, turns: limit === 'turns' ? 3 : 4, changes: 0};
    const original = host.invoke;
    host.invoke = async (op, s, t, p) =>
      op.argumentsJson === narrow.argumentsJson ? {ok: true, data: '範囲内', truncated: false} : original(op, s, t, p);
    const {receipt} = await run();
    assert.equal(receipt.outcome, 'observed');
    assert.equal(receipt.calls, 2);
    assert.equal(requests.length, 0);
    assert.equal(JSON.parse(views[1]).events[0].more.pages, 5);
  }
});

test('自動取得の失敗や参照の不一致を再試行せず、未確認の結果を完全な読取にしません', async () => {
  for (const lost of [true, false]) {
    const {host, run, requests, views} = fixture([next(read), done], text.repeat(2));
    host.autoPage = 'required';
    const original = host.readPage!;
    host.readPage = async (request, s) => {
      const page = await original(request, s);
      if (requests.length < 2) return page;
      if (lost) throw Error();
      return {...page!, snapshot: 'different'};
    };
    const {receipt, events} = await run();
    assert.equal(receipt.outcome, 'incomplete');
    assert.equal(receipt.calls, 3);
    assert.equal(receipt.failures, 1);
    assert.equal(receipt.automaticPageTurns, 1);
    assert.equal(receipt.reads, 0);
    assert.equal(requests.length, 2);
    assert.equal(JSON.parse(views[1]).events[0].more, undefined);
    assert.deepEqual(collectReadings(events).pages, []);
  }
});

test('自動取得中の取り消しを確認し、後続の判断や取得を行いません', async () => {
  const {host, requests, views} = fixture([next(read), done]);
  host.autoPage = 'required';
  const original = host.readPage!;
  const cancel = new AbortController();
  host.readPage = async (request, s) => {
    const page = await original(request, s);
    cancel.abort();
    return page;
  };
  await assert.rejects(runOperations(host, cancel.signal), {name: 'AbortError'});
  assert.equal(requests.length, 1);
  assert.equal(views.length, 1);
});

test('自動取得で部分応答による中断を防ぎ、原文末尾を入力上限内で担当に提示します', async () => {
  const body = '長い日本語の観測🐦。'.repeat(800) + '目印の行';
  const width = 2400;
  const {host, requests} = fixture([], body, width);
  const questions: string[] = [];
  const program = localActions({
    limits: host.limits,
    invoke: host.invoke,
    readPage: host.readPage,
    autoPage: 'required',
    mission: '末尾の記載を確認します。',
    opening: 'compact',
    tools: [{name: read.name, kind: 'read', signature: 'id'}],
    async select({prompt}) {
      const {events} = JSON.parse(prompt.split('\n').at(-1)!);
      questions.push(prompt);
      assert.ok(Buffer.byteLength(JSON.stringify(events)) <= 12600);
      if (!events.length) return JSON.stringify({outcome: 'next', plan, actions: [read]});
      const [seen] = events;
      const eligible =
        !seen.truncated && seen.argumentsJson === read.argumentsJson && seen.window?.data.endsWith('目印の行');
      return JSON.stringify({
        outcome: eligible ? 'ready' : 'blocked',
        actions: [],
        inspection: [],
        extension: [],
        focus: []
      });
    }
  });
  const {receipt, events} = await runOperations(program, signal());
  assert.equal(receipt.outcome, 'observed');
  assert.equal(questions.length, 2);
  assert.equal(requests.length, 3);
  assert.equal(receipt.turns, 3);
  assert.equal(receipt.calls, 4);
  assert.equal(collectReadings(events).pages[0].text, body);
});

test('自動取得は満たせない必須操作を置き換えず、追加の取得や最終判断を代行しません', async () => {
  for (const required of [true, false]) {
    const {host, run, requests, views, calls} = fixture([next(read), {kind: 'blocked', decision: 'declined'}, done]);
    host.autoPage = 'required';
    host.tools = [...host.tools, {name: 'lookup', kind: 'read'}];
    if (!required) host.plan = {...plan, required: ['lookup']};
    const {receipt} = await run();
    assert.equal(receipt.outcome, 'blocked');
    assert.equal(receipt.decision, 'declined');
    assert.equal(receipt.reads, required ? 1 : 0);
    assert.equal(requests.length, required ? 2 : 0);
    assert.equal(calls(), 1);
    assert.equal(views.length, 2);
  }
});

test('一括取得を選んだ場合に限り、新しい複数の必須読取の末尾を各観測の範囲で揃えます', async () => {
  const second = {name: 'follow', argumentsJson: '{"x":7}'};
  const unused = {...read, argumentsJson: '{"id":5}'};
  for (const autoPage of [undefined, 'required', 'batch'] as const) {
    const {host, run, requests, snapshots, views, calls} = fixture([next(read, second, unused), done]);
    host.tools = [...host.tools, {name: second.name, kind: 'read'}];
    host.plan = {reads: 2, changes: 0, required: [read.name, second.name]};
    host.autoPage = autoPage;
    host.limits = {calls: 7, turns: 4, changes: 0};
    const original = host.readPage!;
    host.readPage = async (req, s) => {
      const response = await original(req, s);
      assert.ok(response);
      return req.call.name === read.name ? response : {...response, data: '新'.repeat(response.data.length)};
    };
    const {receipt, events} = await run();
    const hits = autoPage === 'batch' ? 2 : autoPage === 'required' ? 1 : 0;
    assert.equal(receipt.outcome, hits === 2 ? 'observed' : 'incomplete');
    assert.equal(calls(), 3);
    assert.equal(views.length, 2);
    assert.deepEqual([receipt.turns, receipt.calls, receipt.reads], [2 + hits, 3 + hits * 2, hits]);
    assert.equal(receipt.automaticPageTurns ?? 0, hits);
    assert.deepEqual(
      requests.map(q => q.snapshot),
      snapshots.slice(0, hits).flatMap(s => [s, s])
    );
    assert.deepEqual(
      collectReadings(events).pages.map(p => p.text),
      [text, 'α🐦丙新新新新新'].slice(0, hits)
    );
    if (hits === 2) {
      assert.deepEqual(JSON.parse(views[1]).review, [
        {index: 1, offset: 7},
        {index: 2, offset: 7}
      ]);
      assert.equal(receipt.unavailable?.truncated, 1);
      assert.ok(!snapshots.some(value => JSON.stringify([views, receipt]).includes(value)));
    }
  }
});

test('最新の一組で各末尾の取得前に枠を再検査し、足りなければ短い読取と最終判断を残します', async () => {
  const second = {...read, argumentsJson: '{"id":6}'};
  const narrow = {...read, argumentsJson: '{"id":6,"size":1}'};
  for (const limit of ['turns', 'calls']) {
    const {host, run, requests, snapshots, views} = fixture([next(read, second), next(narrow), done]);
    host.plan = {...plan, reads: 2};
    host.autoPage = 'batch';
    host.limits = {calls: limit === 'calls' ? 5 : 10, turns: 4, changes: 0};
    const original = host.invoke;
    host.invoke = async (op, s, t, p) => {
      if (op.argumentsJson === narrow.argumentsJson) return {ok: true, data: '範囲内', truncated: false};
      const value = await original(op, s, t, p);
      return limit === 'turns' && op.argumentsJson === second.argumentsJson && value.ok && 'page' in value
        ? {...value, page: {...value.page, length: 15}}
        : value;
    };
    const {receipt} = await run();
    assert.equal(receipt.outcome, 'observed');
    assert.deepEqual([receipt.turns, receipt.calls, receipt.reads], [4, 5, 2]);
    assert.equal(requests.length, 2);
    assert.ok(requests.every(q => q.snapshot === snapshots[0]));
    assert.equal(JSON.parse(views[1]).events[1].more.shortfall.kind, limit);
  }
});

test('観測の不一致時に残る自動取得を止め、異なる操作の続きや過去の組を再利用しません', async () => {
  const second = {...read, argumentsJson: '{"id":6}'};
  const third = {...read, argumentsJson: '{"id":8}'};
  const {host, run, requests, snapshots} = fixture([next(read, second), next(third), done]);
  host.plan = {...plan, reads: 2};
  host.autoPage = 'batch';
  const original = host.readPage!;
  host.readPage = async (req, s) => {
    const result = await original(req, s);
    return result && requests.length === 1 ? {...result, snapshot: snapshots[1]} : result;
  };
  const {events, receipt} = await run();
  assert.equal(receipt.failures, 1);
  assert.equal(receipt.outcome, 'incomplete');
  assert.deepEqual(
    requests.map(r => r.snapshot),
    [snapshots[0], snapshots[2], snapshots[2]]
  );
  assert.deepEqual(
    collectReadings(events).pages.map(p => p.index),
    [3]
  );
});

test('続きが枠を超えるときは不足数と許可済みの絞り込みを操作判断に渡します', async () => {
  const {host, requests} = fixture([], text.repeat(2));
  const narrow = {...read, argumentsJson: '{"id":2,"size":1}'};
  const program = localActions({
    limits: {calls: 2, turns: 3, changes: 0},
    invoke: async (op, s, t, p) =>
      op.argumentsJson === narrow.argumentsJson
        ? {ok: true, data: '必要な記録', truncated: false}
        : host.invoke(op, s, t, p),
    readPage: host.readPage,
    autoPage: 'batch',
    mission: '必要な範囲を確認してください。',
    opening: 'compact',
    tools: [{name: read.name, kind: 'read', signature: 'id,size?', readHelp: 'size で件数を絞ります。'}],
    async select({prompt}) {
      const {events} = JSON.parse(prompt.split('\n').at(-1)!);
      if (!events.length) return JSON.stringify({outcome: 'next', plan, actions: [read]});
      const base = {inspection: [], extension: [], focus: []};
      if (events.length === 1) {
        assert.deepEqual(events[0].more.shortfall, {kind: 'calls', available: 1, required: 5});
        assert.equal(events[0].readHelp, 'size で件数を絞ります。');
        return JSON.stringify({...base, outcome: 'next', actions: [narrow]});
      }
      return JSON.stringify({...base, outcome: 'ready', actions: []});
    }
  });
  const {receipt, events} = await runOperations(program, signal());
  assert.equal(receipt.outcome, 'observed');
  assert.equal(receipt.calls, 2);
  assert.equal(receipt.reads, 1);
  assert.equal(requests.length, 0);
  assert.equal(events[0].more, undefined);
  assert.deepEqual(
    collectReadings(events).pages.map(p => p.text),
    ['必要な記録']
  );
});
