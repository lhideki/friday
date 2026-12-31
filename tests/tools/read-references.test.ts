import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {collectReadings, readingNotice} from '../../src/tools/operations/readings.ts';

type Mode =
  | 'link'
  | 'pin'
  | 'off'
  | 'stale'
  | 'cut'
  | 'bad'
  | 'previous-cut'
  | 'invisible'
  | 'snippet'
  | 'tight'
  | 'repeat'
  | 'part'
  | 'short'
  | 'unrelated'
  | 'two';
const get = (id: string) => ({name: 'lookup', argumentsJson: JSON.stringify({id})});
const anchor = (index: number, find: string) => ({index, from: 0, find});
type Row = {
  index: number;
  data?: string;
  argumentsJson?: string;
  window?: {start: number; end: number; data: string};
  recalledFor?: number;
  truncated: boolean;
};
const body = (row: Row) => row.data ?? row.window?.data ?? '';
async function run(mode: Mode) {
  const code = mode === 'short' ? 'ABC' : 'L-42🌱Q';
  const first =
    '記録🧶'.repeat(mode === 'invisible' || mode === 'snippet' ? 1260 : 540) +
    (mode === 'snippet' ? '先の記録で見た参照' : '') +
    '【' +
    (mode === 'part' ? 'prefix' : '') +
    code +
    '】' +
    (mode === 'repeat' ? '【' + code + '】' : '') +
    '続き'.repeat(mode === 'invisible' ? 1100 : 440);
  const second = '報'.repeat(mode === 'tight' ? 4020 : 3380) + '【' + (mode === 'stale' ? '別の項目' : code) + '】';
  const query = mode === 'unrelated' ? 'different' : code;
  const asks: string[] = [];
  const requested: string[] = [];
  const plan = {reads: 1, changes: 0, required: ['lookup']};
  const {receipt: r, events} = await runOperations(
    localActions({
      mission: '先の記録で見た参照をたどり、二つの資料の印が一致した場合にだけ伝えます。',
      plan,
      tools: [{name: 'lookup', kind: 'read', signature: 'id'}],
      guideReads: mode === 'off' ? undefined : 'pending',
      selectReadings: 'required',
      limits: {turns: 3, calls: 3, changes: 0},
      invoke: async (call, _signal, ticket) => {
        assert(!ticket);
        const id: string = JSON.parse(call.argumentsJson).id;
        requested.push(id);
        if (id === 'first' || id === 'parallel')
          return {
            ok: true,
            data: id === 'first' ? first : '2件目の記録 【' + code + '】',
            truncated: mode === 'previous-cut'
          };
        if (mode === 'bad') return {ok: false, failure: 'execution'};
        assert.equal(id, query);
        return {ok: true, data: second, truncated: mode === 'cut'};
      },
      select: async ({prompt}) => {
        asks.push(prompt);
        const v = JSON.parse(prompt.split('\n').at(-1)!);
        const rows: Row[] = v.events;
        assert(
          Buffer.byteLength(JSON.stringify(rows)) +
            (v.readOptions ? Buffer.byteLength(JSON.stringify({readOptions: v.readOptions})) : 0) <=
            12600
        );
        const next = (values: string[], pin = false) =>
          JSON.stringify({
            outcome: 'next',
            actions: values.map(get),
            sources: [],
            focus: pin ? [anchor(1, code)] : [],
            extension: []
          });
        if (!rows.length) return next(mode === 'two' ? ['first', 'parallel'] : ['first']);
        if (v.remainingDecisions > 1) return next([query], mode === 'pin');
        const a = rows[0],
          b = rows.at(-1)!;
        if (a.recalledFor !== undefined) {
          assert.match(prompt, /recalledFor/);
          assert.equal(a.recalledFor, b.index);
          assert.equal(a.argumentsJson, get('first').argumentsJson);
          assert.equal(b.argumentsJson, get(query).argumentsJson);
          assert(a.window && a.window.data.includes(code));
          assert.equal(a.window.data, Array.from(first).slice(a.window.start, a.window.end).join(''));
          assert.equal(b.data, second);
        }
        const tag = (x: Row) => body(x).match(/【([^】]+)】/u)?.[1];
        const reference = tag(a);
        if (
          reference &&
          reference === tag(b) &&
          get(reference).argumentsJson === b.argumentsJson &&
          !a.truncated &&
          !b.truncated
        )
          return JSON.stringify({
            outcome: 'ready',
            sources: [1, b.index],
            focus: [anchor(1, reference), anchor(b.index, reference)]
          });
        return JSON.stringify({outcome: 'blocked', sources: [], focus: []});
      }
    }),
    new AbortController().signal
  );
  assert.equal(asks.length, 3);
  assert.equal(r.calls, requested.length);
  const last = JSON.parse(asks[2].split('\n').at(-1)!);
  const previous = JSON.parse(asks[1].split('\n').at(-1)!);
  return {r, events, code, requested, previous, last};
}
test('直前に全文を見た読取の値を次の引数に使った場合、同じ原文の該当箇所を最後の判断に残します', async () => {
  const {r, events, code, requested, last} = await run('link');
  assert.equal(last.events[0].recalledFor, 2);
  assert.deepEqual([r.outcome, r.turns, r.calls, r.selectedReads], ['observed', 3, 2, 2]);
  assert.deepEqual(requested, ['first', code]);
  const packet = JSON.parse(readingNotice(collectReadings(events), '', 4096).split('\n').at(-1)!);
  assert.equal(packet.entries.length, 2);
  assert(packet.entries.every((s: {data: string}) => s.data.includes(code)));
  assert(!JSON.stringify(r).includes(code));
});
test('全文を取得し直前に一部だけ見た場合、その範囲内で参照を復元します', async () => {
  const {r, code, previous, last} = await run('snippet');
  const prior = previous.events[0];
  assert(prior.omitted && prior.window.data.includes(code));
  assert(prior.window.start > 0);
  assert.deepEqual(previous.coverage.whole, []);
  const restored = last.events[0];
  assert.equal(restored.recalledFor, 2);
  assert(restored.window.start >= prior.window.start && restored.window.end <= prior.window.end);
  assert(!last.coverage.whole.includes(1));
  assert.deepEqual([r.outcome, r.turns, r.calls, r.selectedReads], ['observed', 3, 2, 2]);
});
test('同じ引数の照会でも内容が一致しなければ選択も完了もしません', async () => {
  const {r, last} = await run('stale');
  assert.equal(last.events[0].recalledFor, 2);
  assert.equal(r.outcome, 'blocked');
  assert(!r.selectedReads);
});
test('明示指定が優先され、案内を付与しない場合や表示枠が足りない場合は省略を維持します', async () => {
  for (const mode of ['pin', 'off', 'tight'] as const) {
    const {r, last} = await run(mode);
    assert.equal(last.events[0].recalledFor, undefined, mode);
    assert.equal(r.outcome, mode === 'pin' ? 'observed' : 'blocked', mode);
    assert.equal(last.events[1].omitted, false, mode);
  }
});
test('未取得・未表示や別の候補を補完せず、曖昧・短い・部分一致の値を関連付けません', async () => {
  for (const mode of [
    'cut',
    'bad',
    'previous-cut',
    'invisible',
    'repeat',
    'part',
    'short',
    'unrelated',
    'two'
  ] as const) {
    const {last, r} = await run(mode);
    assert(
      last.events.every((e: Row) => e.recalledFor === undefined),
      mode
    );
    assert.equal(r.outcome, 'blocked', mode);
    assert(!r.selectedReads);
  }
});
