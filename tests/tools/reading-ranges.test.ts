import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions} from '../../src/agents/local-actions.ts';
import type {OperationEvent, ReadingRequest} from '../../src/tools/operations/contract.ts';
import {collectReadings, positions, readingNotice} from '../../src/tools/operations/readings.ts';
import {runOperations} from '../../src/tools/operations/session.ts';

const original = '冒頭の印🐦' + '書類📂'.repeat(1300) + '中ほどの印' + '追記\n'.repeat(1800) + '末尾の印';
const read = {name: 'list', argumentsJson: '{"range":"all"}'};
const marks = ['中ほどの印', '冒頭の印', '末尾の印'];
const focus = marks.map(find => ({index: 1, from: 0, find}));
function event(data = original, truncated = false): OperationEvent {
  return {kind: 'read', call: read, result: {ok: true, truncated, data}};
}
type Slice = {data: string; start: number; end: number; length: number; excerpt: boolean};
function verify(part: Slice) {
  const chars = Array.from(original);
  assert.equal(part.data, chars.slice(part.start, part.end).join(''));
  assert.equal(part.length, chars.length);
  assert.ok(part.data.isWellFormed() && part.data.length > 0);
  assert.equal(part.excerpt, part.start > 0 || part.end < chars.length);
}

test('長い同一の観測で離れた複数箇所を選択しても再送・読み増しせず、同じ引数で原文を検証できます', async () => {
  let calls = 0,
    decisions = 0,
    pages = 0;
  const responses = [
    {outcome: 'next', plan: {reads: 1, changes: 0, required: [read.name]}, actions: [read]},
    {outcome: 'review', actions: [], inspection: [], extension: [], focus},
    {outcome: 'ready', actions: [], inspection: [], extension: [], focus}
  ];
  const chars = Array.from(original);
  const source = localActions({
    mission: '同じ資料の冒頭、中ほど、末尾を照合してください。',
    opening: 'compact',
    tools: [{name: read.name, kind: 'read', signature: 'range', readHelp: '選択範囲を指定できます。'}],
    limits: {turns: 4, calls: 3, changes: 0},
    autoPage: 'required',
    invoke: async (call, _signal, ticket, snapshot) => {
      calls++;
      assert.deepEqual(call, read);
      assert.ok(!ticket && snapshot);
      return {ok: true, truncated: true, data: chars.slice(0, 3400).join(''), page: {snapshot, length: chars.length}};
    },
    readPage: async req => {
      pages++;
      return {...req, data: chars.slice(req.from, req.from + 3400).join('')};
    },
    select: async ({prompt}) => {
      const {events} = JSON.parse(prompt.split('\n').at(-1)!);
      assert.ok(Buffer.byteLength(JSON.stringify(events)) <= 12600);
      if (decisions === 2) {
        assert.equal(events.length, 1);
        const [row] = events;
        assert.equal(row.argumentsJson, read.argumentsJson);
        assert.equal(row.truncated, false);
        assert.equal(row.omitted, true);
        assert.equal(row.windows.length, 3);
        for (const [i, part] of row.windows.entries()) {
          verify(part);
          assert.ok(part.data.includes(marks[i]));
        }
      }
      return JSON.stringify(responses[decisions++]);
    }
  });
  const {events, receipt} = await runOperations(source, new AbortController().signal);
  assert.equal(receipt.outcome, 'observed');
  assert.deepEqual(
    [calls, pages, decisions, events.length, receipt.reads, receipt.turns, receipt.calls],
    [1, 2, 3, 1, 1, 4, 3]
  );
  assert.doesNotMatch(JSON.stringify(receipt), /印|"all"|range/);
  const readings = collectReadings(events);
  for (const limit of [0, 600, 980, 1400, 2400, 32000, 80000]) {
    const text = readingNotice(readings, '', limit);
    assert.ok(Buffer.byteLength(text) <= limit);
    assert.ok(!text.includes('range'));
    if (!text.includes('"entries"')) continue;
    const {entries, omitted} = JSON.parse(text.split('\n').at(-1)!);
    assert.ok(entries.length >= 1 && entries.length <= 3);
    for (const part of entries) {
      verify(part);
      assert.equal(part.index, 1);
      assert.equal(part.tool, read.name);
    }
    if (limit >= 1400) for (const mark of marks) assert.ok(entries.some((part: Slice) => part.data.includes(mark)));
    if (limit === 80000) {
      assert.equal(entries.length, 1);
      assert.equal(omitted, false);
    }
    if (limit === 1400) {
      assert.equal(entries.length, 3);
      assert.equal(omitted, true);
    }
  }
});

test('同じ位置の別表記を重複として拒否し、未取得の範囲は見つかったことにしません', () => {
  const p = positions([event()], focus);
  assert.equal(p?.length, 3);
  assert.equal(positions([event()], [focus[1], {index: 1, from: 0, find: ''}]), undefined);
  assert.equal(positions([event()], [focus[2], focus[2]]), undefined);
  const short = event('冒頭の印', true);
  assert.deepEqual(positions([short], [focus[1], focus[2]]), [
    {index: 1, offset: 0},
    {index: 1, offset: null}
  ]);
  assert.equal(collectReadings([short]).pages.length, 0);
});

test('続きが保存されていない読取は引数による絞り込みに切り替え、部分結果を回答へ転送しません', async () => {
  const calls: string[] = [];
  let turn = 0;
  const request = (focus: ReadingRequest[]) => ({outcome: 'ready', actions: [], inspection: [], focus});
  const exact = {...read, argumentsJson: '{"range":"item"}'};
  const host = localActions({
    mission: '必要な項目を照合してください。',
    plan: {reads: 1, changes: 0, required: [read.name]},
    tools: [{name: read.name, kind: 'read', signature: 'range', readHelp: '選択範囲を指定できます。'}],
    limits: {turns: 3, calls: 2, changes: 0},
    invoke: async op => {
      calls.push(op.argumentsJson);
      const narrow = op.argumentsJson === exact.argumentsJson;
      return {ok: true, truncated: !narrow, data: narrow ? '取得済み' : 'PRIVATE_FRAGMENT'};
    },
    select: async ({prompt}) => {
      const {status, events} = JSON.parse(prompt.split('\n').at(-1)!);
      if (turn === 1) {
        assert.equal(events[0].readHelp, '選択範囲を指定できます。');
        assert.equal(events[0].truncated, true);
        assert.equal(status.pendingReads, 1);
      }
      return JSON.stringify(
        [read, exact].map(a => ({outcome: 'next', actions: [a], inspection: []}))[turn++] ??
          request([{index: 2, from: 0, find: ''}])
      );
    }
  });
  const {events, receipt} = await runOperations(host, new AbortController().signal);
  assert.deepEqual(calls, [read.argumentsJson, exact.argumentsJson]);
  assert.equal(receipt.reads, 1);
  assert.equal(receipt.outcome, 'observed');
  const packet = readingNotice(collectReadings(events), '', 1400);
  assert.match(packet, /取得済み/);
  assert.doesNotMatch(packet, /PRIVATE_FRAGMENT/);
});
test('転送に収まらない場合も選んだ観測を残し、変更が挟まれば最新の状態を優先します', () => {
  const selected = {...event(), focus: 0, additionalFocus: [100, 150]};
  const pages = [selected, ...Array.from({length: 12}, () => event('後から得た観測'.repeat(40)))];
  const notice = (events: OperationEvent[]) =>
    JSON.parse(readingNotice(collectReadings(events), '', 1000).split('\n').at(-1)!);
  const reading = notice(pages);
  assert.ok(reading.omitted);
  assert.equal(reading.entries[0].index, 1);
  assert.ok(reading.entries[0].data.includes('冒頭の印'));
  const changed = notice([selected, {...event(), kind: 'change'}, ...pages.slice(1)]);
  assert.equal(changed.lastChange, 2);
  assert.ok(changed.entries.every((e: {index: number}) => e.index > 2));
});

test('説明の大きさ・文字を制限し、冒頭や完了した読取には出しません', async () => {
  for (const [readHelp, truncated] of [
    ['SECRET' + '任'.repeat(340), true],
    ['SECRET\ud800', true],
    ['SECRET', false]
  ] as const) {
    let count = 0;
    const {receipt} = await runOperations(
      localActions({
        mission: '十分な範囲を確認します。',
        plan: {reads: 1, changes: 0, required: [read.name]},
        tools: [{name: read.name, kind: 'read', signature: 'range', readHelp}],
        limits: {turns: 3, calls: 2, changes: 0},
        invoke: async () => ({ok: true, truncated, data: '確認対象'}),
        select: async ({prompt}) => {
          assert.doesNotMatch(prompt, /SECRET/);
          count++;
          return JSON.stringify(
            count === 1
              ? {outcome: 'next', actions: [read], inspection: []}
              : {outcome: 'ready', actions: [], inspection: []}
          );
        }
      }),
      new AbortController().signal
    );
    assert.equal(receipt.reads, Number(!truncated));
    assert.equal(receipt.outcome === 'observed', !truncated);
    assert.equal(count, 2);
  }
});

test('選択の順序と書き方だけを変えた再表示で判断を使い続けません', async () => {
  let turn = 0;
  const steps = [
    {kind: 'next' as const, actions: [read]},
    {kind: 'review' as const, focus},
    {kind: 'review' as const, focus: [focus[2], {index: 1, from: 0, find: ''}, focus[0]]}
  ];
  const {receipt} = await runOperations(
    {
      plan: {reads: 1, changes: 0, required: [read.name]},
      tools: [{name: read.name, kind: 'read'}],
      limits: {turns: 4, calls: 2, changes: 0},
      invoke: async () => ({ok: true, truncated: false, data: original}),
      choose: async () => steps[turn++]
    },
    new AbortController().signal
  );
  assert.equal(receipt.outcome, 'stalled');
  assert.deepEqual([receipt.calls, receipt.reads, turn], [1, 1, 3]);
});

const ledgerRead = {name: 'list', argumentsJson: '{"range":"latest"}'};
const checkAt = {name: 'list', argumentsJson: '{"range":"key-075"}'};
const full = '先に読んだ原文'.repeat(160);
const section = '降水量の確認資料';
const fragment = '📎\n\\\t'.repeat(560) + section + ' 番号 key-075 転送しない' + '雪山'.repeat(1520);

test('絞り込みに必要な位置を元の読取と引数に結び付けて示し、新たに完全な記録を取得します', async () => {
  const issued: string[] = [];
  let turn = 0;
  const host = localActions({
    mission: section + 'の対象を一覧から絞り込んで報告してください。',
    tools: [
      {name: read.name, kind: 'read', signature: 'range', readHelp: 'range には範囲または一覧の番号を指定できます。'}
    ],
    limits: {turns: 3, calls: 3, changes: 0},
    plan: {reads: 2, changes: 0, required: [read.name]},
    invoke: async ({argumentsJson}) => {
      issued.push(argumentsJson);
      if (argumentsJson === read.argumentsJson) return {ok: true, truncated: false, data: full};
      if (argumentsJson === ledgerRead.argumentsJson) return {ok: true, truncated: true, data: fragment};
      assert.equal(argumentsJson, checkAt.argumentsJson);
      return {ok: true, truncated: false, data: '範囲を限定して取得した観測値'};
    },
    select: async ({prompt}) => {
      const {events, status} = JSON.parse(prompt.split('\n').at(-1)!);
      assert.ok(Buffer.byteLength(JSON.stringify(events)) <= 12600);
      const next = (...actions: (typeof read)[]) => JSON.stringify({outcome: 'next', actions, inspection: []});
      turn++;
      if (turn === 1) return next(read, ledgerRead);
      const [previous, row] = events;
      assert.equal(previous.data, full);
      assert.equal(row.index, 2);
      assert.equal(row.argumentsJson, ledgerRead.argumentsJson);
      assert.equal(row.truncated, true);
      assert.equal(row.omitted, true);
      assert.equal(row.data, undefined);
      if (turn === 2) {
        assert.equal(status.pendingReads, 1);
        const part: Slice = row.window;
        assert.ok(part && part.excerpt);
        assert.ok(part.data.includes(section) && part.data.isWellFormed());
        assert.equal(part.data, Array.from(fragment).slice(part.start, part.end).join(''));
        assert.equal(part.length, Array.from(fragment).length);
        const key = part.data.match(/番号 (key-\d+)/)?.[1];
        assert.ok(key);
        return next({name: ledgerRead.name, argumentsJson: JSON.stringify({range: key})});
      }
      assert.equal(row.window, undefined);
      assert.equal(status.pendingReads, 0);
      return JSON.stringify({outcome: 'ready', actions: [], inspection: []});
    }
  });
  const {events, receipt} = await runOperations(host, new AbortController().signal);
  assert.deepEqual(issued, [read.argumentsJson, ledgerRead.argumentsJson, checkAt.argumentsJson]);
  assert.deepEqual([receipt.outcome, receipt.calls, receipt.turns, receipt.reads], ['observed', 3, 3, 2]);
  assert.equal(receipt.unavailable?.truncated, 1);
  const output = readingNotice(collectReadings(events), '', 9000);
  assert.match(output, /範囲を限定して取得した観測値/);
  assert.doesNotMatch(output + JSON.stringify(receipt), /key-075|転送しない/);
});

test('部分取得の該当箇所を表示できても、完全な情報の代わりに数えません', async () => {
  let decisions = 0;
  const {receipt, events} = await runOperations(
    localActions({
      mission: section,
      tools: [{name: read.name, kind: 'read', signature: 'range', readHelp: '番号で限定できます。'}],
      limits: {turns: 3, calls: 2, changes: 0},
      plan: {reads: 1, changes: 0, required: [read.name]},
      invoke: async () => ({ok: true, truncated: true, data: fragment}),
      select: async ({prompt}) => {
        if (!decisions++) return JSON.stringify({outcome: 'next', actions: [ledgerRead], inspection: []});
        const {events} = JSON.parse(prompt.split('\n').at(-1)!);
        assert.ok(events[0].window?.data.includes(section));
        return JSON.stringify({outcome: 'ready', actions: [], inspection: []});
      }
    }),
    new AbortController().signal
  );
  assert.equal(receipt.outcome, 'incomplete');
  assert.deepEqual([receipt.reads, receipt.calls, collectReadings(events).pages.length], [0, 1, 0]);
});

test('絞り込みの手がかりはホストの説明、依頼との一致、未取得の続きの有無を確認します', async () => {
  for (const mode of ['noHelp', 'unrelated', 'page', 'malformed', 'manual', 'tight', 'last', 'again', 'mutation']) {
    let turn = 0;
    const shorter = '📂'.repeat(3400 - Array.from(section).length) + section;
    const fixed =
      mode === 'mutation'
        ? {reads: 1, changes: 1, required: [read.name, 'apply']}
        : {reads: 1, changes: 0, required: [read.name]};
    const {receipt} = await runOperations(
      localActions({
        mission: mode === 'unrelated' ? 'XYZ123' : section,
        plan: fixed,
        tools: [
          {
            name: read.name,
            kind: 'read',
            signature: 'range',
            readHelp: mode === 'noHelp' ? undefined : '番号を指定できます。'
          },
          {name: 'apply', kind: 'change', signature: 'id'}
        ],
        writer: {principal: 'test', approve: () => undefined, lookup: () => undefined},
        limits: {turns: mode === 'last' ? 2 : 5, calls: 8, changes: 1},
        readPage: async () => {
          throw Error('続きは要求しません。');
        },
        invoke: async (call, _, ticket, snapshot) => {
          assert.equal(ticket, undefined);
          if (call.argumentsJson === read.argumentsJson)
            return {ok: true, truncated: false, data: 'x'.repeat(mode === 'tight' ? 12120 : 5)};
          if (mode === 'page')
            return {ok: true, truncated: true, data: shorter, page: {snapshot: snapshot!, length: 4100}};
          return {ok: true, truncated: true, data: fragment + (mode === 'malformed' ? '\ud800' : '')};
        },
        select: async ({prompt}) => {
          const {events} = JSON.parse(prompt.split('\n').at(-1)!);
          assert.ok(Buffer.byteLength(JSON.stringify(events)) <= 12600);
          if (!turn++)
            return JSON.stringify({
              outcome: 'next',
              actions: mode === 'last' || mode === 'tight' ? [read, ledgerRead] : [ledgerRead],
              inspection: []
            });
          const partial = events.find((e: {truncated: boolean}) => e.truncated);
          assert.equal(partial.omitted, true);
          assert.equal(Boolean(partial.more), mode === 'page');
          if (mode === 'tight') {
            assert.equal(events[0].data.length, 12120);
            assert.equal(partial.window, undefined);
          }
          if ((mode === 'manual' || mode === 'again') && turn === 2) {
            assert.ok(partial.window?.data.includes(section));
            return JSON.stringify(
              mode === 'manual'
                ? {outcome: 'review', actions: [], inspection: [], focus: [{index: 1, from: 0, find: '見当たらない'}]}
                : {outcome: 'next', actions: [read], inspection: []}
            );
          }
          assert.equal(partial.window, mode === 'manual' ? 'not_found' : undefined);
          return JSON.stringify({outcome: 'blocked', actions: [], inspection: []});
        }
      }),
      new AbortController().signal
    );
    assert.equal(receipt.outcome, 'blocked', mode);
    assert.equal(receipt.changes, 0);
    assert.equal(turn, ['manual', 'again'].includes(mode) ? 3 : 2);
  }
});
