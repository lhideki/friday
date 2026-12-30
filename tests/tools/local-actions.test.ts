import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type ActionQuestion, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import type {OperationProof} from '../../src/tools/operations/contract.ts';

const read = {name: 'inspect', argumentsJson: '{"id":4}'};
const change = {name: 'activate', argumentsJson: '{"id":4}'};
const inspection = {mode: 'ensure', read, targetJson: '{"id":4}', expectedJson: '{"active":true}'};
const fixed = {reads: 1, changes: 1, required: ['inspect', 'activate']};
const start = {outcome: 'next', plan: fixed, actions: [read], inspection: []};
const act = {outcome: 'next', actions: [change], inspection: [inspection]};
const finish = {outcome: 'ready', actions: [], inspection: []};

function testHost(queue: unknown[]) {
  const questions: ActionQuestion[] = [];
  const state = {active: false, calls: 0};
  let record: OperationProof | undefined;
  const host: LocalActions = {
    mission: 'Ensure the specified record is active.',
    limits: {calls: 8, changes: 1, turns: 5},
    tools: [
      {name: read.name, kind: 'read', signature: 'id'},
      {name: change.name, kind: 'change', signature: 'id'}
    ],
    select: async q => {
      questions.push(q);
      const answer = queue.shift();
      return typeof answer === 'string' ? answer : JSON.stringify(answer);
    },
    invoke: async (action, _, ticket) => {
      state.calls++;
      if (ticket) {
        state.active = true;
        record = {
          actor: 'actor-private',
          target: 'key-private',
          action,
          ticket,
          committed: true,
          at: performance.now()
        };
      }
      return {ok: true, truncated: false, data: JSON.stringify({id: 4, active: state.active})};
    },
    writer: {
      principal: 'actor-private',
      approve: (action, proposal) => {
        // The proposed test can never change the checks the host accepts.
        if (
          action.name !== change.name ||
          action.argumentsJson !== change.argumentsJson ||
          proposal?.expectedJson !== inspection.expectedJson
        )
          return;
        return {mode: 'ensure', target: 'key-private', read, matches: data => JSON.parse(data).active};
      },
      lookup: () => record
    }
  };
  return {questions, state, host, run: () => runOperations(localActions(host), new AbortController().signal)};
}

test('実行担当の最初の判断で前提を固定し、後続には残り枠と同じ条件を伝えます', async () => {
  const {run, questions, state} = testHost([start, act, finish]);
  const {receipt} = await run();
  assert.equal(receipt.outcome, 'confirmed');
  assert.equal(state.calls, 4);
  assert.equal(state.active, true);
  assert.equal(questions.length, 3);
  const views = questions.map(q => JSON.parse(q.prompt.split('\n').at(-1)!));
  assert.equal(views[0].plan, undefined);
  assert.deepEqual(views[1].plan, fixed);
  assert.equal(views[1].status.availableReads, 4);
  assert.equal(views[2].status.pendingChanges, 0);
  assert.equal(views[2].status.confirmed, 1);
  assert.equal(views[2].remainingDecisions, 3);
  assert.deepEqual(
    views[2].events.map((e: {kind: string}) => e.kind),
    ['read', 'read', 'change', 'read']
  );
  assert.doesNotMatch(JSON.stringify(questions), /actor-private|key-private|ticket/);
  for (const [i, q] of questions.entries()) {
    const {schema, strict} = q.format.json_schema;
    assert.equal(strict, true);
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.required, Object.keys(schema.properties));
    assert.equal(schema.required.includes('plan'), i === 0);
    assert.ok(!('$schema' in schema));
  }
});
test('事前承認した条件があるときは最初から計画の上書きを受け付けません', async () => {
  const {host, run, state, questions} = testHost([start]);
  host.plan = fixed;
  assert.equal((await run()).receipt.outcome, 'blocked');
  assert.equal(state.calls, 0);
  assert.ok(!questions[0].format.json_schema.schema.required.includes('plan'));
});
test('担当が変更権限を自分で追加したり、判定条件を緩めたりできません', async () => {
  for (const replacement of [
    {...act, grant: true},
    {...act, inspection: [{...inspection, read: change}]},
    {...act, inspection: [{...inspection, expectedJson: '{"active":false}'}]},
    {...act, actions: [{...change, argumentsJson: '{"id":8}'}]},
    {...act, plan: {reads: 0, changes: 0, required: []}},
    {...act, actions: [read, change]},
    {...act, outcome: 'ready'},
    {...act, actions: []}
  ]) {
    const {state, run} = testHost([start, replacement, finish]);
    const {receipt} = await run();
    assert.ok(['denied', 'blocked'].includes(receipt.outcome));
    assert.equal(state.active, false);
    assert.equal(state.calls, 1);
  }
  const {host, run, state} = testHost([start, act, finish]);
  delete host.writer;
  assert.equal((await run()).receipt.outcome, 'infeasible');
  assert.equal(state.calls, 0);
});
test('判断枠不足、無効な応答、予算拒否で変更を送らずに停止します', async () => {
  for (const next of ['{', 'x'.repeat(24001), undefined]) {
    const {run, state} = testHost([start, next, act]);
    assert.equal((await run()).receipt.outcome, 'blocked');
    assert.equal(state.calls, 1);
  }
});
test('長い観測は欠落を明示し、結果内の操作を自動実行しません', async () => {
  const {host, questions, run} = testHost([{...start, plan: {reads: 1, changes: 0, required: ['inspect']}}, finish]);
  host.invoke = async () => ({ok: true, truncated: false, data: 'private観測'.repeat(1600)});
  const {receipt} = await run();
  assert.equal(receipt.outcome, 'observed');
  assert.equal(receipt.changes, 0);
  assert.doesNotMatch(questions[1].prompt, /private/);
  assert.match(questions[1].prompt, /"omitted":true/);
});
test('選択中の中止は操作に進まず、未完了の結果を成功扱いしません', async () => {
  const {host, state} = testHost([]);
  const c = new AbortController();
  host.select = async () => {
    c.abort();
    return JSON.stringify(start);
  };
  await assert.rejects(runOperations(localActions(host), c.signal), {name: 'AbortError'});
  assert.equal(state.calls, 0);
});
test('実行担当が省略の有無とまだ足りない操作を確認できます', async () => {
  const {host, run, questions} = testHost([start, act, finish]);
  host.invoke = async () => ({ok: true, data: 'partial', truncated: true});
  const {receipt} = await run();
  const view = JSON.parse(questions[1].prompt.split('\n').at(-1)!);
  assert.equal(view.events[0].truncated, true);
  assert.deepEqual(view.status.pendingRequired, ['inspect', 'activate']);
  assert.equal(view.status.pendingReads, 1);
  assert.equal(receipt.outcome, 'incomplete');
  assert.equal(receipt.changes, 0);
});
