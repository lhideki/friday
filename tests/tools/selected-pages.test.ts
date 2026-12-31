import test from 'node:test';
import assert from 'node:assert/strict';
import {localActions, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {collectReadings, readingNotice} from '../../src/tools/operations/readings.ts';
import type {Choice, LocalProgram, PageRequest} from '../../src/tools/operations/contract.ts';

const read = (id: number) => ({name: 'inspect', argumentsJson: JSON.stringify({id})});
const points = (...ids: number[]) => ids.map(index => ({index, from: 3, find: ''}));
const initial = {outcome: 'next', sources: [], focus: [], actions: [read(1)], extension: []};
const again = {...initial, actions: [read(2), read(3), read(4)]};
const stop = {...initial, outcome: 'blocked', actions: []};
const choose = (...ids: number[]) => ({...stop, outcome: 'more', focus: points(...ids)});
const start = ['前提', '🌳北側', '🍁奥側', '🌱南側'];
const run = (host: LocalProgram) => runOperations(host, new AbortController().signal);
function fixture(steps: unknown[], caps: Partial<LocalActions['limits']> = {}) {
  const views: string[] = [];
  const requests: PageRequest[] = [];
  const sent: number[] = [];
  const host: LocalActions = {
    mission: '北側と南側の記録を照合します。',
    tools: [{kind: 'read', name: 'inspect', signature: 'id'}],
    limits: {turns: 4, changes: 0, calls: 6, ...caps},
    plan: {reads: 1, required: ['inspect'], changes: 0},
    autoPage: 'packed',
    selectReadings: 'required',
    select: async ({prompt}) => {
      views.push(prompt.split('\n').at(-1)!);
      return JSON.stringify(steps.shift() ?? stop);
    },
    invoke: async (call, _, ticket, snapshot) => {
      const {id} = JSON.parse(call.argumentsJson);
      sent.push(id);
      if (ticket || !snapshot) return {ok: false};
      const data = start[id - 1];
      if (id === 1) return {ok: true, data, truncated: false};
      return {ok: true, data, truncated: true, page: {length: id === 3 ? 7 : 5, snapshot}};
    },
    readPage: async req => {
      requests.push(structuredClone(req));
      const {id} = JSON.parse(req.call.argumentsJson);
      return {...req, data: id === 3 ? (req.from === 3 ? '中継中' : '終') : id === 2 ? '黄緑' : '橙色'};
    }
  };
  return {host, views, requests, sent, play: () => run(localActions(host))};
}

test('最低件数の達成後に必要な続きを二件選び、残りの一判断でそれぞれの原文を渡します', async () => {
  const {play, views, requests, sent} = fixture([
    initial,
    again,
    choose(4, 2),
    {outcome: 'ready', sources: [2, 4], focus: []}
  ]);
  const {receipt: r, events} = await play();
  assert.deepEqual([r.outcome, r.calls, r.turns, r.reads, r.selectedReads], ['observed', 6, 4, 3, 2]);
  assert.deepEqual(
    [r.pageCalls, r.manualPageGroups, r.automaticPageTurns, r.packedPageTurns],
    [2, 1, undefined, undefined]
  );
  assert.deepEqual(sent, [1, 2, 3, 4]);
  assert.deepEqual(
    requests.map(q => q.call),
    [read(4), read(2)]
  );
  assert.deepEqual(JSON.parse(views[2]).status.pageGroups, [{indices: [2, 4], pages: 2}]);
  assert.equal(JSON.parse(views[3]).status.pageGroups, undefined);
  assert.ok(requests.every(req => !views.join('').includes(req.snapshot)));
  const packet = readingNotice(collectReadings(events), '', 2000);
  assert.ok(packet.includes('🌳北側黄緑') && packet.includes('🌱南側橙色'));
  assert.doesNotMatch(packet, /奥側/);
});

test('続きは三ページまでに制限し、必要な分だけ取得します', async () => {
  for (const ids of [[2, 3], [2, 3, 4], [4], [2, 2]]) {
    const {play, requests, views} = fixture(
      [initial, again, choose(...ids), {outcome: 'blocked', sources: [], focus: []}],
      {calls: 9}
    );
    const {receipt: r} = await play();
    assert.deepEqual(
      JSON.parse(views[2])
        .status.pageGroups.map((g: {pages: number}) => g.pages)
        .sort(),
      [2, 3, 3]
    );
    const valid = ids.length === 1 || (ids[1] === 3 && ids.length === 2);
    assert.equal(requests.length, valid ? (ids.length === 2 ? 3 : 1) : 0);
    assert.equal(r.outcome === 'blocked' && r.decision === 'declined', valid);
    assert.ok(r.calls <= 7);
  }
});

test('組全体を事前に照合し、未許可・位置違い・説明文の指定・枠不足なら一件も送りません', async () => {
  for (const mode of ['off', 'calls', 'offset', 'find', 'bad-index', 'turns']) {
    const selected = choose(2, 4);
    if (mode === 'offset') selected.focus[1].from = 4;
    if (mode === 'find') selected.focus[1].find = '値';
    if (mode === 'bad-index') selected.focus[1].index = 7;
    const {play, requests, host} = fixture([initial, again, selected], {
      calls: mode === 'calls' ? 5 : 6,
      turns: mode === 'turns' ? 3 : 4
    });
    if (mode === 'off') host.autoPage = 'batch';
    const {receipt: r} = await play();
    assert.equal(requests.length, 0, mode);
    assert.notEqual(r.outcome, 'observed');
  }
});

test('異なる観測の混入時は後続を取りやめ、読取を再実行しません', async () => {
  const {play, requests, sent, host} = fixture([
    initial,
    again,
    choose(2, 4),
    {outcome: 'ready', sources: [2], focus: []}
  ]);
  const original = host.readPage!;
  host.readPage = async (q, s) => {
    const answer = await original(q, s);
    return answer && {...answer, call: read(4)};
  };
  const {receipt: r} = await play();
  assert.deepEqual([r.calls, r.failures, r.selectedReads, r.manualPageGroups], [5, 1, undefined, undefined]);
  assert.deepEqual([requests.length, sent.length], [1, 4]);
  assert.notEqual(r.outcome, 'observed');
});

test('直接呼び出しでも別の組の観測・重複・位置違い・未許可の組を拒否します', async () => {
  for (const mode of ['prior', 'duplicate', 'disabled', 'wrong', 'unfunded']) {
    const {host, requests} = fixture([], {turns: 6, calls: mode === 'unfunded' ? 4 : 8});
    const steps: Choice[] = [
      {kind: 'next', actions: [read(1)]},
      {kind: 'next', actions: mode === 'prior' ? [read(2)] : [read(2), read(4)]},
      ...(mode === 'prior' ? [{kind: 'next' as const, actions: [read(4)]}] : []),
      {kind: 'more', index: 2, from: 3, also: [{index: mode === 'duplicate' ? 2 : 3, from: mode === 'wrong' ? 4 : 3}]}
    ];
    if (mode === 'disabled') host.autoPage = 'batch';
    const {receipt: r} = await run({...localActions(host), choose: async () => steps.shift()!});
    assert.ok(['denied', 'infeasible'].includes(r.outcome), mode);
    assert.equal(requests.length, 0, mode);
  }
});

test('別の組が提示されていても、引数を表示できない観測を含む組を承認しません', async () => {
  const {host, requests, play, views} = fixture([], {calls: 8});
  const wide = {name: 'inspect', argumentsJson: JSON.stringify({id: 2, padding: '書'.repeat(950)})};
  let turn = 0;
  host.select = async ({prompt}) => {
    views.push(prompt.split('\n').at(-1)!);
    turn++;
    if (turn === 1) return JSON.stringify(initial);
    if (turn === 2) return JSON.stringify({...again, actions: [wide, read(3), read(4)]});
    if (turn === 3) return JSON.stringify(choose(2, 4));
    return JSON.stringify({outcome: 'blocked', sources: [], focus: []});
  };
  const invoke = host.invoke;
  host.invoke = async (call, s, t, p) =>
    JSON.parse(call.argumentsJson).id === 1
      ? {ok: true, truncated: false, data: '長'.repeat(3500)}
      : invoke(call, s, t, p);
  const {receipt: r} = await play();
  const shown = JSON.parse(views[2]);
  assert.equal(shown.events[1].argumentsJson, undefined);
  assert.deepEqual(shown.status.pageGroups, [{indices: [3, 4], pages: 3}]);
  assert.deepEqual([r.outcome, r.decision, requests.length], ['blocked', 'invalid', 0]);
});

test('続きの案内は選べる組に合わせて伝え、最後の判断には付けません', async () => {
  for (const grouped of [true, false]) {
    const {host, play} = fixture([initial, again, grouped ? choose(4, 2) : choose(2), stop]);
    if (!grouped) host.autoPage = 'batch';
    const select = host.select;
    const instructions: string[] = [];
    host.select = async (input, signal) => {
      instructions.push(input.prompt.split('\n').slice(0, -1).join('\n'));
      return select(input, signal);
    };
    await play();
    assert.equal(instructions.length, 4);
    const page = instructions[2];
    assert.doesNotMatch(instructions.join('\n'), /undefined/);
    assert.match(page, /more\.from/);
    assert.match(page, /more\.shortfall/);
    assert.equal(page.includes('status.pageGroups'), grouped);
    assert.equal(page.includes('focus は1件だけ'), !grouped);
    assert.doesNotMatch(instructions[3], /more\.from|status\.pageGroups/);
  }
});
