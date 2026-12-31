import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {collectReadings, readingNotice} from '../../src/tools/operations/readings.ts';

const label = '前半の記録';
const follow = '現在の記録';
const subject = '未選択の行';
const long = '🌂材料'.repeat(1020);
const one = '資料' + long + label + '「B26」' + long + subject + long + '終末';
const two = '品目' + long + follow + '「B26」' + long;
const read = (id: number) => ({name: 'inspect', argumentsJson: JSON.stringify({id})});
const lookup = (index: number, find: string) => ({index, from: 0, find});
const end = {extension: [], sources: [], focus: [], actions: []};
type Mode =
  | 'same'
  | 'pair'
  | 'off'
  | 'unknown'
  | 'partial'
  | 'untouched'
  | 'repeat'
  | 'mismatch'
  | 'hidden'
  | 'crowded'
  | 'wide'
  | 'reset';
async function compare(mode: Mode, options: Partial<LocalActions> = {}) {
  const same = mode === 'same';
  const views: {text: string; kept: number[]; counts: number[]; full: number[]}[] = [];
  const issued: number[] = [];
  const content = [same ? one + two : one, mode === 'mismatch' ? two.replace('B26', 'B29') : two, '小さい記録'];
  const invoke = (id: number) =>
    mode === 'wide' && id === 1
      ? {name: 'inspect', argumentsJson: JSON.stringify({id, note: 'extra'.repeat(405)})}
      : read(id);
  const source = same ? 1 : 2;
  const refs = [lookup(1, mode === 'unknown' ? '指定のない用語' : label), lookup(source, follow)];
  const count = same ? 1 : mode === 'crowded' ? 3 : 2;
  const answer = {...end, outcome: 'ready', sources: same ? [1] : [1, 2], focus: refs};
  const program = localActions({
    mission: '前回と現在の識別記号が同じかを両方の原文で照合してください。',
    limits: {calls: 4, changes: 0, turns: mode === 'reset' ? 5 : 4},
    plan: {reads: 1, changes: 0, required: ['inspect']},
    tools: [{kind: 'read', name: 'inspect', signature: 'id'}],
    selectReadings: 'required',
    guideReads: 'pending',
    reviewContext: mode === 'off' ? undefined : 'previous',
    async select(q) {
      const x = JSON.parse(q.prompt.split('\n').at(-1)!);
      assert(Buffer.byteLength(JSON.stringify(x.events)) <= 12600);
      const reads: string[] = [];
      const counts: number[] = [];
      const full: number[] = [];
      for (const row of x.events) {
        if (row.data) full.push(row.index);
        const parts = row.windows ?? [row.window];
        const shown = parts.filter((y: unknown) => y && typeof y === 'object');
        counts.push(shown.length);
        for (const w of shown) {
          assert.equal(row.argumentsJson, invoke(row.index).argumentsJson);
          assert.equal(
            Array.from(content[row.index - 1])
              .slice(w.start, w.end)
              .join(''),
            w.data
          );
          reads.push(w.data);
        }
      }
      const text = reads.join('\n');
      views.push({text, kept: x.coverage.kept, counts, full});
      if (views.length === 1)
        return JSON.stringify({...end, outcome: 'next', actions: Array.from({length: count}, (_, i) => invoke(i + 1))});
      if (views.length === 2) return JSON.stringify({...end, outcome: 'review', focus: [refs[0]]});
      if (views.length === 3)
        return JSON.stringify({...end, outcome: 'review', focus: [mode === 'repeat' ? refs[0] : refs[1]]});
      if (mode === 'reset' && views.length === 4)
        return JSON.stringify({...end, outcome: 'review', focus: [lookup(2, '品目')]});
      if (mode === 'hidden') return JSON.stringify({...answer, focus: [lookup(1, subject), refs[1]]});
      const ok = text.includes(label + '「B26」') && text.includes(follow + '「B26」');
      return JSON.stringify(ok ? answer : {...end, outcome: 'blocked'});
    },
    async invoke(call) {
      const {id} = JSON.parse(call.argumentsJson);
      issued.push(id);
      return {ok: true, data: content[id - 1], truncated: mode === 'partial' && id === 1};
    },
    ...options
  });
  const {receipt, events} = await runOperations(program, new AbortController().signal);
  return {
    receipt,
    issued,
    views,
    packet: receipt.selectedReads ? readingNotice(collectReadings(events), '', 4056) : ''
  };
}

for (const mode of ['pair', 'same', 'crowded'] as const)
  test('直前の再表示箇所と今回の照合箇所を引数付きで比較します ' + mode, async () => {
    const {views, issued, receipt, packet} = await compare(mode);
    assert.equal(receipt.outcome, 'observed');
    assert.equal(receipt.turns, 4);
    assert.equal(receipt.reviews, 2);
    assert.deepEqual(issued, mode === 'pair' ? [1, 2] : mode === 'same' ? [1] : [1, 2, 3]);
    assert.deepEqual(views[3].kept, [1]);
    assert.deepEqual(views[3].counts, mode === 'same' ? [2] : mode === 'pair' ? [1, 1] : [1, 1, 0]);
    if (mode === 'crowded') assert.deepEqual(views[3].full, [3]);
    assert(packet.includes(label) && packet.includes(follow));
    assert(!packet.includes(subject));
  });
test('見つからない・未取得・明示しない場合には前の読取箇所を補いません', async () => {
  for (const mode of ['off', 'unknown', 'partial', 'untouched'] as const) {
    const {receipt, views} = await compare(mode, mode === 'untouched' ? {guideReads: undefined} : {});
    assert.equal(receipt.outcome, 'blocked');
    assert.deepEqual(views[3].kept, []);
  }
});
test('直前の引数が枠に収まらなければ今回の原文を優先します', async () => {
  const active = await compare('wide');
  const normal = await compare('wide', {reviewContext: undefined});
  assert.deepEqual(active, normal);
  assert(active.views.at(-1)?.text.includes(follow));
  assert.deepEqual(active.views.at(-1)?.kept, []);
  assert.equal(active.receipt.outcome, 'blocked');
});
test('見えていない行、異なる対象、同じ再表示の連続を承認せず、表示を連鎖させません', async () => {
  for (const mode of ['hidden', 'mismatch', 'repeat', 'reset'] as const) {
    const {receipt, views, packet} = await compare(mode);
    assert.equal(receipt.outcome, mode === 'repeat' ? 'stalled' : 'blocked');
    assert.equal(packet, '');
    assert.deepEqual(views.at(-1)?.text.includes(subject), false);
    if (mode === 'reset') assert(!views.at(-1)?.text.includes(label));
  }
});
