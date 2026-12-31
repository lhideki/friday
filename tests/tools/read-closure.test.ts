import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {collectReadings, readingNotice} from '../../src/tools/operations/readings.ts';
import type {Choice, LocalProgram} from '../../src/tools/operations/contract.ts';

const read = (n: number) => ({name: 'read', argumentsJson: JSON.stringify({n})});
const next = (n: number) => ({outcome: 'next', actions: [read(n)], sources: [], extension: [], focus: []});
const quote = (find: string, index = 1) => ({index, from: 0, find});
const rejected = {...next(907), focus: [quote('見えていない引用')]};
const conflict = {...next(907), sources: [1]};
const answer = {outcome: 'ready', sources: [1], focus: [quote('数値📘123')]};
const decline = {outcome: 'stop_detail', sources: [], focus: []};
const boot = {changes: 0, reads: 1, required: ['read']};

async function simulate(steps: unknown[], overrides: Partial<LocalActions> = {}) {
  const calls: number[] = [],
    prompts: string[] = [],
    schemas: string[][] = [];
  const session = localActions({
    tools: [
      {name: 'read', kind: 'read', signature: 'n'},
      {name: 'change', kind: 'change', signature: 'n'},
      {name: 'help', kind: 'describe', signature: 'name'}
    ],
    limits: {turns: 3, calls: 2, changes: 0},
    plan: boot,
    mission: '最初の報告書から対象の数値を確認して伝えてください。',
    reconsiderRead: 'through-final',
    assessReads: 'reasons',
    selectReadings: 'required',
    readLoop: 'continuous',
    offerRead: 'feasible',
    guideReads: 'routes',
    async select({prompt, format}) {
      prompts.push(prompt);
      schemas.push((format.json_schema.schema as {required: string[]}).required);
      const response = steps.shift();
      return response === undefined ? undefined : typeof response === 'string' ? response : JSON.stringify(response);
    },
    async invoke(op) {
      const n = JSON.parse(op.argumentsJson).n;
      calls.push(n);
      return {ok: true, truncated: n === 4, data: n === 1 ? '数値📘123' : '別の記録' + n};
    },
    ...overrides
  });
  const result = await runOperations(session, new AbortController().signal);
  return {...result, calls, prompts, schemas, views: prompts.map(p => JSON.parse(p.split('\n').at(-1)!))};
}
test('任意の追加読取を破棄した後、残る最後の判断を明示した根拠の選択に使えます', async () => {
  for (const invalid of [rejected, conflict]) {
    const {receipt: r, calls, prompts, views, schemas, events} = await simulate([next(1), invalid, answer]);
    assert.deepEqual(
      [r.turns, r.calls, r.outcome, r.selectedReads, r.readCorrection],
      [3, 1, 'observed', 1, invalid === rejected ? 'focus' : 'sources']
    );
    assert.deepEqual(calls, [1]);
    assert.deepEqual(schemas.at(-1)?.toSorted(), ['focus', 'outcome', 'sources']);
    assert.equal(views[2].remainingDecisions, 1);
    assert.deepEqual(views[2].tools, []);
    assert.equal(views[2].status.readCorrection, r.readCorrection);
    assert.match(prompts[2], /取得済み/);
    assert.doesNotMatch(
      JSON.stringify([events, prompts, r]),
      /見えていない引用|907|表示した根拠に基づく読取に限ります/
    );
    assert.match(readingNotice(collectReadings(events), '', 1200), /数値📘123/);
  }
});
test('追加の枠を申請せず、長い実行でも最後の判断を一度だけ使います', async () => {
  const {
    calls,
    receipt: r,
    views
  } = await simulate(
    [
      ...Array.from({length: 6}, (_, i) => next(10 + i)),
      conflict,
      {outcome: 'ready', sources: [2], focus: [quote('別の記録11', 2)]}
    ],
    {
      limits: {turns: 8, calls: 16, changes: 0}
    }
  );
  assert.equal(r.turns, 8);
  assert.deepEqual(calls, [10, 11, 12, 13, 14, 15]);
  assert.equal(r.outcome, 'observed');
  assert.equal(r.readCorrection, 'sources');
  assert.equal(views[7].status.remaining, 10);
});
test('見送りと判断の費用が確保できない場合は取得済みの根拠を勝手に回答に回しません', async () => {
  for (const end of [decline, undefined, '{', next(3), {...answer, sources: []}, {...answer, focus: rejected.focus}]) {
    const {receipt: r, calls} = await simulate([next(1), rejected, end, answer]);
    assert.deepEqual([r.turns, r.calls, r.outcome, r.selectedReads], [3, 1, 'blocked', undefined]);
    assert.deepEqual(calls, [1]);
    if (end === decline) assert.equal(r.readConcern, 'stop_detail');
    if (!end) assert.equal(r.decision, 'unavailable');
  }
});
test('必須作業と最終判断の枠を確保できない場合、保持案の却下後に完了判断を始めません', async () => {
  for (const plan of [
    {...boot, reads: 2},
    {...boot, required: ['help']}
  ]) {
    const {calls, receipt: r} = await simulate([next(1), rejected, answer], {
      plan,
      limits: {calls: 4, turns: 3, changes: 0}
    });
    assert.deepEqual(calls, [1]);
    assert.equal(r.turns, 2);
    assert.equal(r.readCorrection, undefined);
    assert.equal(r.selectedReads, undefined);
  }
});
test('既存の訂正設定と操作枠の制限は維持します', async () => {
  for (const opt of [
    {reconsiderRead: 'followup'},
    {reconsiderRead: 'once'},
    {reconsiderRead: undefined},
    {limits: {turns: 3, calls: 1, changes: 0}}
  ] as const) {
    const {calls, receipt: r} = await simulate([next(1), conflict, answer], opt);
    assert.deepEqual(calls, [1]);
    assert.deepEqual([r.outcome, r.decision, r.readCorrection, r.turns], ['blocked', 'invalid', undefined, 2]);
  }
});
test('未承認の操作、未知の根拠、計画の変更、判断済みの辞退は完了判断に切り替えません', async () => {
  for (const proposal of [
    {...rejected, actions: [{...read(2), name: 'change'}]},
    {...conflict, sources: [7]},
    {...conflict, extension: [{reads: 1, required: []}]},
    {...rejected, actions: [{name: 'read', argumentsJson: '{'}]},
    '年',
    {...decline, actions: [], extension: [], outcome: 'stop_safety'}
  ]) {
    const {receipt: r, calls} = await simulate([next(1), proposal, answer]);
    assert.deepEqual(calls, [1]);
    assert.deepEqual([r.turns, r.selectedReads, r.readCorrection], [2, undefined, undefined]);
  }
});
test('最後の判断で取得時の途中切れを出典にしません', async () => {
  const {receipt: r, calls} = await simulate([next(1), next(4), conflict, {...answer, sources: [2], focus: []}], {
    limits: {turns: 4, calls: 4, changes: 0}
  });
  assert.deepEqual(calls, [1, 4]);
  assert.deepEqual([r.turns, r.readCorrection, r.outcome, r.selectedReads], [4, 'sources', 'blocked', undefined]);
});
test('提案をやり直せる余裕があれば追加読取も選べますが、訂正は一度だけです', async () => {
  const extra = {limits: {turns: 4, calls: 3, changes: 0}};
  const a = await simulate([next(1), conflict, next(2), answer], extra);
  assert.deepEqual(a.calls, [1, 2]);
  assert.equal(a.receipt.outcome, 'observed');
  const b = await simulate([next(1), conflict, rejected, answer], extra);
  assert.deepEqual(b.calls, [1]);
  assert.equal(b.receipt.turns, 3);
  assert.equal(b.receipt.decision, 'invalid');
});
test('選択側が違反しても実行側が最終判断の操作や根拠のない完了を拒否します', async () => {
  const responses: Choice[] = [
    {kind: 'next', actions: [read(3)]},
    {kind: 'more', index: 1, from: 1},
    {kind: 'review', focus: [quote('数値')]},
    {kind: 'ready'},
    {kind: 'reconsiderRead', reason: 'focus'}
  ];
  for (const reply of responses) {
    const calls: number[] = [];
    const host: LocalProgram = {
      limits: {turns: 3, calls: 2, changes: 0},
      tools: [{kind: 'read', name: 'read'}],
      plan: boot,
      reconsiderRead: 'through-final',
      async invoke(op) {
        calls.push(JSON.parse(op.argumentsJson).n);
        return {ok: true, data: '数値', truncated: false};
      },
      async choose(ctx) {
        if (ctx.turns === 1) return {kind: 'next', actions: [read(1)]};
        if (ctx.turns === 2) return {kind: 'reconsiderRead', reason: 'focus'};
        return reply;
      }
    };
    const {receipt: r} = await runOperations(host, new AbortController().signal);
    assert.deepEqual([r.turns, r.outcome, r.decision, r.selectedReads], [3, 'blocked', 'invalid', undefined]);
    assert.deepEqual(calls, [1]);
  }
});
