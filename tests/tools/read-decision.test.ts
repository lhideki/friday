import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type ActionQuestion, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {collectReadings} from '../../src/tools/operations/readings.ts';

const read = (id: string) => ({name: 'inspect', argumentsJson: JSON.stringify({id})});
const next = (...actions: ReturnType<typeof read>[]) =>
  JSON.stringify({outcome: 'next', actions, extension: [], focus: []});
const ready = JSON.stringify({outcome: 'ready', actions: [], extension: [], focus: []});
const view = (q: ActionQuestion) => JSON.parse(q.prompt.split('\n').at(-1)!);
const sources = new Map([
  ['a', {ok: true as const, data: '{"id":"a","size":8}', truncated: false}],
  ['b', {ok: true as const, data: '{"id":"b","size":3}', truncated: false}],
  ['many', {ok: true as const, data: '[{"id":"b","size":13},{"', truncated: true}],
  ['empty', {ok: true as const, data: ' ', truncated: false}],
  ['long', {ok: true as const, data: '📄'.repeat(4700) + '最終項', truncated: false}]
]);
function execute(steps: ((q: ActionQuestion) => string)[], options: Partial<LocalActions> = {}) {
  const questions: ActionQuestion[] = [];
  const calls: string[] = [];
  const program = localActions({
    mission: '対象 a と b の大きさを比べてください。',
    limits: {calls: 8, turns: 5, changes: 2},
    plan: {reads: 2, changes: 0, required: ['inspect']},
    tools: [
      {kind: 'read', name: 'inspect', signature: 'id', readHelp: 'id で1件を取得します。'},
      {kind: 'change', name: 'erase', signature: 'id,secret_memo'},
      {kind: 'describe', name: 'details', signature: 'name'}
    ],
    writer: {
      principal: 'local',
      readbacks: [{change: 'erase', reads: ['inspect']}],
      approve: () => undefined,
      lookup: () => undefined
    },
    select: async q => {
      questions.push(q);
      return steps[questions.length - 1]?.(q);
    },
    invoke: async call => {
      const id = JSON.parse(call.argumentsJson).id;
      calls.push(id);
      return call.name === 'details'
        ? {ok: true, data: '読み取ります。', truncated: false}
        : (sources.get(id) ?? {ok: false});
    },
    ...options
  });
  return {questions, calls, done: runOperations(program, new AbortController().signal)};
}

test('調査では必要な読取が揃えば、無関係な途中切れを埋める操作を要しません', async () => {
  const {questions, calls, done} = execute([() => next(read('a'), read('many'), read('b')), () => ready]);
  const {receipt, events} = await done;
  assert.equal(receipt.outcome, 'observed');
  assert.deepEqual(calls, ['a', 'many', 'b']);
  assert.deepEqual(
    collectReadings(events).pages.map(p => p.index),
    [1, 3]
  );
  const second = view(questions[1]);
  assert.equal(second.coverage.minimumMet, true);
  assert.deepEqual(second.coverage.complete, [1, 3]);
  assert.deepEqual(second.coverage.refine, [2]);
  assert.deepEqual(second.coverage.paging, []);
  assert.equal(second.canWrite, false);
  assert.equal(second.readbacks, undefined);
  assert.deepEqual(
    second.tools.map((t: string[]) => t[1]),
    ['inspect', 'details']
  );
  for (const q of questions) {
    assert.doesNotMatch(q.prompt, /secret_memo|erase|targetJson|expectedJson/);
    assert.deepEqual(q.format.json_schema.schema.required, ['outcome', 'actions', 'extension', 'focus']);
    assert.equal(q.format.json_schema.schema.additionalProperties, false);
  }
});

test('同じ読取件数でも対象が不足する場合は、引数を絞ってから判断できます', async () => {
  const {questions, calls, done} = execute([() => next(read('a'), read('many')), () => next(read('b')), () => ready], {
    plan: {reads: 1, changes: 0, required: ['inspect']}
  });
  const {receipt} = await done;
  assert.deepEqual(calls, ['a', 'many', 'b']);
  assert.equal(receipt.outcome, 'observed');
  assert.equal(receipt.revisions, undefined);
  const a = view(questions[1]),
    b = view(questions[2]);
  assert.equal(a.coverage.minimumMet, true);
  assert.deepEqual(a.coverage.complete, [1]);
  assert.equal(a.events[1].readHelp, 'id で1件を取得します。');
  assert.deepEqual(b.coverage.complete, [1, 3]);
  assert.deepEqual(b.coverage.refine, [2]);
  assert.equal(b.coverage.extraCalls, 5);
  assert.equal(b.coverage.extraDecisions, 2);
});

test('失敗、空、説明、部分取得は原文の件数に含めず、未達での完了提案を拒否します', async () => {
  const {questions, calls, done} = execute([
    () => next(read('x'), read('empty'), read('many')),
    () => next({name: 'details', argumentsJson: '{"id":"a"}'}, read('a')),
    () => ready
  ]);
  const {receipt} = await done;
  assert.equal(receipt.outcome, 'incomplete');
  assert.equal(receipt.changes, 0);
  assert.equal(calls.length, 5);
  const state = view(questions[2]);
  assert.equal(state.coverage.minimumMet, false);
  assert.deepEqual(state.coverage.complete, [5]);
  assert.deepEqual(state.coverage.refine, [3]);
  assert.deepEqual(state.coverage.unavailable, [1, 2]);
  assert.equal(state.coverage.extraCalls, 2);
  assert.equal(state.coverage.extraDecisions, 1);
});

test('取得済みの長文は再表示、保存された続きはページ、枠に収まらない続きは絞り込みと区別します', async () => {
  for (const calls of [4, 8]) {
    const {questions, done} = execute(
      [
        () => next(read('long'), read('small'), read('cut')),
        () => JSON.stringify({outcome: 'blocked', actions: [], focus: [], extension: []})
      ],
      {
        plan: {reads: 1, changes: 0, required: []},
        limits: {calls, turns: 5, changes: 0},
        invoke: async (call, _signal, _ticket, snapshot) => {
          if (call.argumentsJson === read('long').argumentsJson) return sources.get('long')!;
          return {
            ok: true,
            truncated: true,
            data: '123',
            page: {snapshot: snapshot!, length: call.argumentsJson === read('small').argumentsJson ? 6 : 12}
          };
        },
        readPage: async () => undefined
      }
    );
    const {receipt} = await done;
    assert.equal(receipt.outcome, 'blocked');
    assert.equal(receipt.decision, 'declined');
    const {coverage} = view(questions[1]);
    assert.deepEqual(coverage.complete, [1]);
    assert.deepEqual(coverage.redisplay, [1]);
    assert.deepEqual(coverage.paging, calls === 4 ? [2] : [2, 3]);
    assert.deepEqual(coverage.refine, calls === 4 ? [3] : []);
    assert.equal(receipt.pageCalls, undefined);
  }
});

test('読取しか許されない計画に変更を提案しても操作を送信しません', async () => {
  for (const inspect of [[], [{mode: 'perform', read: read('a'), targetJson: '{}', expectedJson: '{}'}]]) {
    const {done, calls} = execute([
      () => next(read('a'), read('b')),
      () => JSON.stringify({outcome: 'next', actions: [{name: 'erase', argumentsJson: '{}'}], inspection: inspect})
    ]);
    const {receipt} = await done;
    assert.ok(['denied', 'blocked'].includes(receipt.outcome));
    assert.equal(receipt.changes, 0);
    assert.deepEqual(calls, ['a', 'b']);
  }
});

test('初回の権限一覧は保ち、確定した調査計画にのみ判断の簡略化を適用します', async () => {
  const {questions, done} = execute(
    [
      () =>
        JSON.stringify({outcome: 'next', plan: {reads: 1, changes: 0, required: ['inspect']}, actions: [read('a')]}),
      () => JSON.stringify({...JSON.parse(ready), inspection: []})
    ],
    {opening: 'compact', plan: undefined}
  );
  const {receipt} = await done;
  assert.equal(receipt.outcome, 'observed');
  assert.equal(view(questions[0]).coverage, undefined);
  assert.equal(view(questions[0]).canWrite, true);
  assert.ok(view(questions[0]).readbacks);
  assert.equal(view(questions[1]).coverage.minimumMet, true);
  assert.equal(view(questions[1]).canWrite, false);
});
