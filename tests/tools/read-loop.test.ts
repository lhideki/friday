import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {collectReadings, readingNotice} from '../../src/tools/operations/readings.ts';

const read = (n: number) => ({name: 'record', argumentsJson: JSON.stringify({n})});
const stop = {outcome: 'blocked', sources: [], focus: [], actions: [], extension: []};
const next = (...ids: number[]) => ({...stop, outcome: 'next', actions: ids.map(read)});
const quote = (index: number, find: string) => ({index, from: 0, find});
const answer = (...keys: string[]) => ({
  ...stop,
  outcome: 'ready',
  sources: keys.map((_, i) => i + 1),
  focus: keys.map((s, i) => quote(i + 1, s))
});
const keys = ['原票🌳の値は甲', '照合先の値は乙', '確認日の日付は丙'];
const request = '原票🌳、照合先、確認日の記載を順番に照合して報告します。';
const data = [
  keys[0] + '\n' + '田'.repeat(1450),
  keys[1] + '\n' + '海'.repeat(2400),
  keys[2] + '\n' + '空'.repeat(960)
];
type Row = {
  index: number;
  argumentsJson?: string;
  data?: string;
  omitted: boolean;
  window?: {start: number; end: number; length: number; excerpt: boolean; data: string};
};
type View = {
  request: string;
  events: Row[];
  readHistory?: {steps: {turn: number; through: number; calls: number}[]; restored: number[]};
  readOptions?: unknown;
  remainingDecisions: number;
};
const size = (x: unknown) => Buffer.byteLength(JSON.stringify(x));
function includes(row: Row, key: string) {
  return row.argumentsJson === read(row.index).argumentsJson && !!(row.data ?? row.window?.data)?.includes(key);
}
async function run(choose: (v: View, at: number) => unknown, extra: Partial<LocalActions> = {}) {
  const views: View[] = [],
    calls: number[] = [],
    prompts: string[] = [];
  const program = localActions({
    mission: request,
    plan: {reads: 3, changes: 0, required: []},
    tools: [{name: 'record', kind: 'read', signature: 'n:int'}],
    limits: {calls: 5, turns: 4, changes: 0},
    selectReadings: 'required',
    offerRead: 'feasible',
    guideReads: 'routes',
    readLoop: 'continuous',
    async select({prompt}) {
      const v: View = JSON.parse(prompt.split('\n').at(-1)!);
      assert.equal(v.request, request);
      assert(
        size(v.events) +
          (v.readHistory ? size({readHistory: v.readHistory}) : 0) +
          (v.readOptions ? size({readOptions: v.readOptions}) : 0) <=
          12600
      );
      views.push(v);
      prompts.push(prompt);
      return JSON.stringify(choose(v, views.length));
    },
    async invoke(op) {
      const n = JSON.parse(op.argumentsJson).n;
      calls.push(n);
      return {ok: true, truncated: false, data: data[n - 1]};
    },
    ...extra
  });
  const {receipt, events} = await runOperations(program, new AbortController().signal);
  return {receipt, events, calls, views, prompts};
}
const step = (v: View, at: number) =>
  at <= 3 ? next(at) : v.events.every((e, i) => includes(e, keys[i])) ? answer(...keys) : stop;

test('同じ判断枠で古い原文を維持し、依頼と三つの観測を照合して著者に渡します', async () => {
  const control = await run(step, {readLoop: undefined});
  const p = await run(step);
  assert.equal(control.receipt.outcome, 'blocked');
  assert.deepEqual(p.calls, control.calls);
  assert.equal(p.prompts[0], control.prompts[0]);
  assert.equal(p.receipt.calls, 3);
  assert.equal(p.receipt.turns, 4);
  assert.equal(p.receipt.outcome, 'observed');
  assert.equal(p.receipt.selectedReads, 3);
  const final = p.views.at(-1)!;
  assert.deepEqual(final.readHistory?.restored, [1]);
  assert.equal(final.events[2].data, data[2]);
  assert.equal(final.events[1].data, data[1]);
  const text = readingNotice(collectReadings(p.events), request, 2100);
  const handoff = JSON.parse(text.split('\n').at(-1)!);
  assert.deepEqual(handoff.sources, [1, 2, 3]);
  for (const [i, key] of keys.entries())
    assert(handoff.entries.some((e: Row) => e.index === i + 1 && e.data?.includes(key)));
});

test('直前に実行した操作のまとまりと再表示を区別し、提案を結果や履歴に残しません', async () => {
  const p = await run(
    (_, i) => [next(1, 2), {...stop, outcome: 'review', focus: [quote(2, '記録にない問合せ')]}, next(3), stop][i - 1]
  );
  assert.deepEqual(p.calls, [1, 2, 3]);
  const state = p.views.at(-1)!;
  assert.deepEqual(
    state.readHistory?.steps.map(t => [t.turn, t.through, t.calls]),
    [
      [2, 2, 2],
      [3, 2, 2],
      [4, 3, 3]
    ]
  );
  assert(!p.prompts.slice(2).join('').includes('記録にない問合せ'));
  assert.equal(p.receipt.outcome, 'blocked');
});

test('保持した範囲は同じ引数と観測にあるコードポイント単位の抜粋で、表示外の値を作りません', async () => {
  const p = await run(step, {
    invoke: async op => {
      const n = JSON.parse(op.argumentsJson).n;
      return {ok: true, truncated: false, data: n === 3 ? keys[2] + '空'.repeat(1560) : data[n - 1]};
    }
  });
  const rows = p.views.at(-1)!.events;
  for (const i of [0, 1]) {
    const w = rows[i].window;
    assert(w && w.excerpt);
    assert.equal(w.length, Array.from(data[i]).length);
    assert.equal(w.data, Array.from(data[i]).slice(w.start, w.end).join(''));
    assert.equal(rows[i].argumentsJson, read(i + 1).argumentsJson);
    assert.equal(w.data.isWellFormed(), true);
    assert(rows[i].omitted);
  }
});

test('取得時の途中切れと失敗は新しい履歴からも回答の根拠にできません', async () => {
  for (const mode of ['partial', 'error', 'blank']) {
    const p = await run((_, i) => (i < 4 ? next(i) : answer(...keys)), {
      invoke: async op => {
        const n = JSON.parse(op.argumentsJson).n;
        if (n === 1 && mode === 'error') return {ok: false};
        return {
          ok: true,
          truncated: n === 1 && mode === 'partial',
          data: n === 1 && mode === 'blank' ? ' ' : data[n - 1]
        };
      }
    });
    assert.notEqual(p.receipt.outcome, 'observed');
    assert(!p.receipt.selectedReads);
    assert(!p.views.some(v => v.readHistory?.restored.includes(1)));
  }
});

test('最新の原文と読取引数は履歴より優先します', async () => {
  const latest = '😀'.repeat(3000);
  const p = await run((_, i) => (i <= 2 ? next(i) : stop), {
    plan: {reads: 2, changes: 0, required: []},
    invoke: async op => ({
      ok: true,
      truncated: false,
      data: op.argumentsJson === read(2).argumentsJson ? latest : data[0]
    })
  });
  assert.equal(p.views.at(-1)!.events[1].data, latest);
  assert.equal(p.views.at(-1)!.events[1].argumentsJson, read(2).argumentsJson);
});

test('古い根拠を間違った観測番号に結び直した要求は拒否します', async () => {
  const p = await run((_, i) => (i < 4 ? next(i) : answer(keys[1], keys[0], keys[2])));
  assert.equal(p.receipt.outcome, 'blocked');
  assert(!p.receipt.selectedReads);
});

test('明示的な出典のないホストでは従来の判断を維持します', async () => {
  const a = await run((_, i) => (i === 1 ? next(1) : stop), {selectReadings: undefined});
  const b = await run((_, i) => (i === 1 ? next(1) : stop), {selectReadings: undefined, readLoop: undefined});
  assert.deepEqual(a.prompts, b.prompts);
  assert.deepEqual(a.calls, b.calls);
});

test('変更を含む計画で操作の承認、履歴、確認要件を変えません', async () => {
  const host: Partial<LocalActions> = {
    limits: {calls: 6, turns: 5, changes: 1},
    tools: [
      {name: 'record', kind: 'read', signature: 'n'},
      {name: 'touch', kind: 'change', signature: 'n'}
    ],
    writer: {principal: 'local', approve: () => assert.fail('承認は依頼していません'), lookup: () => undefined},
    plan: {reads: 1, changes: 1, required: ['touch']}
  };
  const choose = (_: View, i: number) => ({
    outcome: i === 1 ? 'next' : 'blocked',
    actions: i === 1 ? [read(1)] : [],
    extension: [],
    focus: [],
    inspection: []
  });
  const a = await run(choose, host),
    b = await run(choose, {...host, readLoop: undefined});
  assert.deepEqual(a.prompts, b.prompts);
  assert.deepEqual(a.calls, [1]);
  assert.equal(a.receipt.changes, 0);
  assert.equal(a.receipt.decision, 'declined');
  assert.equal(a.views.length, 2);
});
test('先に見た抜粋の再掲で未表示の範囲を開いたり根拠に加えたりしません', async () => {
  const hidden = '未表示の欄';
  const content = keys[0] + '星'.repeat(7000) + hidden;
  const p = await run((_, i) => (i <= 3 ? next(i) : answer(hidden, keys[1], keys[2])), {
    invoke: async op => {
      const n = JSON.parse(op.argumentsJson).n;
      return {ok: true, truncated: false, data: n === 1 ? content : data[n - 1]};
    }
  });
  assert.equal(p.receipt.outcome, 'blocked');
  assert(p.prompts.every(q => !q.includes(hidden)));
  const before = p.views[1].events[0].window;
  const restored = p.views[3].events[0].window;
  assert(before && restored);
  assert(restored.start >= before.start && restored.end <= before.end);
  assert.equal(restored.data, Array.from(content).slice(restored.start, restored.end).join(''));
});
test('手動の再表示は同じ観測と照合できた範囲だけを記録します', async () => {
  const p = await run((_, i) => [next(1), {...stop, outcome: 'review', focus: [quote(1, keys[0])]}, stop][i - 1], {
    plan: {reads: 1, changes: 0, required: []}
  });
  assert.equal(p.receipt.reviews, 1);
  assert.deepEqual(p.calls, [1]);
  assert.deepEqual(p.views[2].readHistory?.steps.at(-1), {turn: 3, through: 1, calls: 1, reviewed: [1]});
});
test('操作と判断が残っていても、明示した見送りを独断で続行しません', async () => {
  const p = await run((_, i) => (i === 1 ? next(1) : {...stop, outcome: 'stop_safety'}), {
    assessReads: 'reasons',
    plan: {reads: 1, changes: 0, required: []}
  });
  assert.equal(p.receipt.readConcern, 'stop_safety');
  assert.equal(p.receipt.outcome, 'blocked');
  assert.equal(p.receipt.turns, 2);
  assert.deepEqual(p.calls, [1]);
});

test('一時的に狭まった表示が、以前に全文を照合した範囲を狭め続けません', async () => {
  const p = await run((_, i) => (i < 5 ? next(i) : stop), {
    limits: {calls: 4, turns: 5, changes: 0},
    plan: {reads: 4, changes: 0, required: []},
    invoke: async op => {
      const n = JSON.parse(op.argumentsJson).n;
      return {ok: true, truncated: false, data: n === 4 ? '新'.repeat(520) : data[n - 1]};
    }
  });
  const narrow = p.views[3].events[0].window;
  const wider = p.views[4].events[0].window;
  assert.equal(p.views[1].events[0].data, data[0]);
  assert(narrow && wider);
  assert(wider.end - wider.start > narrow.end - narrow.start);
  assert.equal(wider.data, Array.from(data[0]).slice(wider.start, wider.end).join(''));
  assert.deepEqual(p.views[4].readHistory?.restored, [1]);
  assert.equal(p.views[4].events[3].data, '新'.repeat(520));
});
