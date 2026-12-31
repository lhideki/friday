import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {collectReadings, readingNotice} from '../../src/tools/operations/readings.ts';

const title = '確認指定の記号';
const begin = '🧶\n"'.repeat(300) + title + ' 番号 r-53 ';
const part = begin + '紙'.repeat(3400 - Array.from(begin).length);
const tail = '青'.repeat(2800) + ' 照合結果は北';
const other = '辺'.repeat(3400);
const read = (id: string) => ({name: 'inspect', argumentsJson: JSON.stringify({id})});
const next = (...ids: string[]) => ({outcome: 'next', actions: ids.map(read), focus: [], sources: [], extension: []});
const blocked = {...next(), outcome: 'blocked'};
const finish = (index: number, find: string) => ({outcome: 'ready', sources: [index], focus: [{index, from: 0, find}]});

type Mode = 'pressure' | 'page' | 'narrow' | 'long' | 'disabled' | 'promote' | 'damaged' | 'unseen' | 'same' | 'match';
async function search(mode: Mode) {
  const issued: string[] = [];
  const pages: number[] = [];
  const prompts: string[] = [];
  const bodies = new Map([
    ['base', '前提'],
    ['a', mode === 'damaged' ? part + '\ud800' : part],
    ['b', other],
    ['c', mode === 'match' ? '水'.repeat(3950) + title : mode === 'pressure' ? '水'.repeat(3950) : other],
    ['r-53', tail],
    ['long', part + tail]
  ]);
  const program: LocalActions = {
    mission: title + 'に該当する項目の結果を報告します。',
    plan: {reads: 1, changes: 0, required: ['inspect']},
    limits: {calls: 5, turns: mode === 'long' ? 2 : 4, changes: 0},
    tools: [{name: 'inspect', kind: 'read', signature: 'id'}],
    selectReadings: 'required',
    guideReads: mode === 'disabled' ? undefined : 'pending',
    autoPage: 'packed',
    invoke: async (call, _, ticket, snapshot) => {
      const {id} = JSON.parse(call.argumentsJson);
      issued.push(id);
      const data = bodies.get(id);
      if (!data || ticket) return {ok: false};
      if (['r-53', 'base', 'long'].includes(id)) return {ok: true, truncated: false, data};
      if (mode === 'narrow' || mode === 'damaged' || mode === 'unseen') return {ok: true, truncated: true, data};
      return {ok: true, truncated: true, data, page: {snapshot: snapshot!, length: Array.from(data + tail).length}};
    },
    readPage: async p => {
      pages.push(p.from);
      return {...p, data: tail};
    },
    select: async ({prompt}) => {
      prompts.push(prompt);
      const q = JSON.parse(prompt.split('\n').at(-1)!);
      const rows = q.events;
      assert.ok(Buffer.byteLength(JSON.stringify(rows)) <= 12600);
      if (rows.length === 0) return JSON.stringify(next(mode === 'long' ? 'long' : 'base'));
      if (mode === 'long') {
        const row = rows[0];
        return JSON.stringify(
          row.window?.data.includes(title) ? finish(1, title) : {outcome: 'blocked', sources: [], focus: []}
        );
      }
      if (rows.length === 1) return JSON.stringify(next('a', 'b', 'c'));
      if (prompts.length === 3) {
        assert.deepEqual(q.coverage.seen, [1]);
        assert.equal(rows[0].data, '前提');
        for (const row of rows.slice(1)) {
          if (!row.window) continue;
          assert.ok(row.argumentsJson && row.truncated && row.omitted && row.window.data.isWellFormed());
          const body = bodies.get(JSON.parse(row.argumentsJson).id)!;
          assert.equal(row.window.data, Array.from(body).slice(row.window.start, row.window.end).join(''));
          assert.equal(row.window.length, Array.from(body).length);
        }
        const row = rows[1],
          data = row.data ?? row.window?.data;
        if (mode === 'match') {
          assert.equal(rows[3].data, '水'.repeat(3950) + title);
          return JSON.stringify(blocked);
        }
        if (mode === 'promote') return JSON.stringify({...blocked, ...finish(2, title)});
        if (!data?.includes(title)) return JSON.stringify(blocked);
        if (mode === 'narrow' || mode === 'damaged') {
          const match = data.match(/番号 (r-\d+)/u);
          return JSON.stringify(match ? next(match[1]) : blocked);
        }
        if (mode === 'unseen') return JSON.stringify({...blocked, ...finish(2, '未表示')});
        if (mode === 'same')
          return JSON.stringify({...blocked, outcome: 'review', focus: [{index: 2, from: 0, find: '存在しない'}]});
        return JSON.stringify({
          ...blocked,
          outcome: 'more',
          focus: [{index: row.index, from: row.more.from, find: ''}]
        });
      }
      if (mode === 'same') {
        assert.equal(rows[1].window, 'not_found');
        return JSON.stringify(blocked);
      }
      const row = mode === 'narrow' ? rows[4] : rows[1];
      return JSON.stringify(
        (row.data ?? row.window?.data)?.includes('照合結果は北') && !row.truncated
          ? finish(row.index, '照合結果は北')
          : {outcome: 'blocked', sources: [], focus: []}
      );
    }
  };
  const result = await runOperations(localActions(program), new AbortController().signal);
  return {...result, prompts, issued, pages};
}

test('申告した最低数の後にも新しい三件の途中結果を比較し、必要な観測だけを最後まで取得します', async () => {
  for (const mode of ['page', 'pressure'] as const) {
    const {receipt: r, events, prompts, issued, pages} = await search(mode);
    assert.deepEqual([r.outcome, r.reads, r.calls, r.turns, r.selectedReads], ['observed', 2, 5, 4, 1]);
    assert.deepEqual(issued, ['base', 'a', 'b', 'c']);
    assert.deepEqual(pages, [3400]);
    assert.equal(r.automaticPageTurns, undefined);
    const view = JSON.parse(prompts[2].split('\n').at(-1)!);
    for (const row of view.events.slice(1)) assert.ok(row.data || row.window?.data);
    assert.deepEqual(view.coverage.paging, [2, 3, 4]);
    assert.deepEqual(
      collectReadings(events).pages.map(p => p.index),
      [1, 2]
    );
    assert.match(readingNotice(collectReadings(events), '', 1300), /照合結果は北/);
  }
});

test('保存範囲の外に続く場合は取得した識別子で絞り込み、断片を原稿に転送しません', async () => {
  const {receipt: r, events, issued, pages} = await search('narrow');
  assert.deepEqual([r.outcome, r.reads, r.unavailable?.truncated, r.selectedReads], ['observed', 2, 3, 1]);
  assert.deepEqual(issued, ['base', 'a', 'b', 'c', 'r-53']);
  assert.deepEqual(pages, []);
  const packet = readingNotice(collectReadings(events), '', 1300);
  assert.match(packet, /照合結果は北/);
  assert.deepEqual(JSON.parse(packet.split('\n').at(-1)!).sources, [5]);
  assert.doesNotMatch(packet + JSON.stringify(r), /r-53|確認指定|番号 r-|argumentsJson/);
});

test('取得済みの長い原文を最後の判断で照合し、表示範囲だけを選べます', async () => {
  const {receipt: r, events, prompts} = await search('long');
  assert.deepEqual([r.outcome, r.turns, r.calls, r.selectedReads], ['observed', 2, 1, 1]);
  const {coverage, tools} = JSON.parse(prompts[1].split('\n').at(-1)!);
  assert.deepEqual([coverage.seen, coverage.whole, tools], [[1], [], []]);
  const packet = readingNotice(collectReadings(events), '', 1400);
  assert.ok(packet.includes(title));
  assert.doesNotMatch(packet, /照合結果は北/);
});

test('既定の表示と再表示の位置を守り、断片や壊れた文字を根拠にしません', async () => {
  for (const mode of ['disabled', 'promote', 'unseen', 'damaged', 'same', 'match'] as const) {
    const {receipt: r, pages, issued, prompts} = await search(mode);
    assert.deepEqual([r.outcome, r.selectedReads, r.reads, r.calls], ['blocked', undefined, 1, 4], mode);
    assert.deepEqual(pages, []);
    assert.equal(issued.length, 4);
    if (mode === 'promote' || mode === 'unseen') assert.equal(r.decision, 'invalid');
    if (mode === 'same') assert.equal(prompts.length, 4);
  }
});

test('表示できた完全な読取でも見ていない箇所や全文の指定を拒否します', async () => {
  for (const focus of [[], [{index: 1, from: 0, find: '照合結果は北'}]]) {
    const {receipt: r} = await runOperations(
      localActions({
        mission: title,
        limits: {turns: 2, calls: 1, changes: 0},
        plan: {changes: 0, reads: 1, required: []},
        tools: [{name: 'inspect', kind: 'read', signature: 'id'}],
        guideReads: 'pending',
        selectReadings: 'required',
        invoke: async () => ({ok: true, data: part + tail, truncated: false}),
        select: async ({prompt}) => {
          const q = JSON.parse(prompt.split('\n').at(-1)!);
          if (!q.events.length) return JSON.stringify(next('a'));
          assert.ok(q.events[0].window.data.includes(title));
          assert.ok(!q.events[0].window.data.includes('照合結果は北'));
          return JSON.stringify({outcome: 'ready', sources: [1], focus});
        }
      }),
      new AbortController().signal
    );
    assert.deepEqual([r.outcome, r.decision, r.calls, r.selectedReads], ['blocked', 'invalid', 1, undefined]);
  }
});
test('説明と完全な原文の枠を奪わず、引数を入れられない読取を結果だけで表示しません', async () => {
  for (const kind of ['describe', 'read'] as const) {
    const large = {name: 'inspect', argumentsJson: JSON.stringify({id: '書'.repeat(950)})};
    const shown = '文'.repeat(3800);
    const {receipt: r} = await runOperations(
      localActions({
        mission: title,
        limits: {turns: 4, calls: 4, changes: 0},
        plan: {changes: 0, reads: 1, required: ['inspect']},
        tools: [
          {name: 'inspect', kind: 'read', signature: 'id', readHelp: '照合対象の番号を指定できます。'},
          {name: 'lookup', kind, signature: 'id'}
        ],
        guideReads: 'pending',
        selectReadings: 'required',
        invoke: async call =>
          call.name === 'lookup'
            ? {ok: true, truncated: kind === 'describe', data: shown}
            : {ok: true, truncated: true, data: part},
        select: async ({prompt}) => {
          const q = JSON.parse(prompt.split('\n').at(-1)!);
          if (!q.events.length) return JSON.stringify({...next(), actions: [large, {...read('b'), name: 'lookup'}]});
          const [unbound, other] = q.events;
          assert.ok(!unbound.argumentsJson && !unbound.data && !unbound.window);
          assert.equal(other.data, shown);
          assert.equal(q.readOptions[0].name, 'inspect');
          assert.ok(
            Buffer.byteLength(JSON.stringify(q.events)) +
              Buffer.byteLength(JSON.stringify({readOptions: q.readOptions})) <=
              12600
          );
          return JSON.stringify(blocked);
        }
      }),
      new AbortController().signal
    );
    assert.deepEqual([r.outcome, r.calls, r.decision], ['blocked', 2, 'declined']);
  }
});
