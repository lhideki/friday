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

function readingRows(question: ActionQuestion) {
  const {events} = JSON.parse(question.prompt.split('\n').at(-1)!);
  assert.ok(Buffer.byteLength(JSON.stringify(events)) <= 12600);
  return events as {
    index: number;
    argumentsJson?: string;
    data?: string;
    truncated: boolean;
    omitted: boolean;
  }[];
}

const readOnly = {reads: 1, changes: 0, required: ['inspect']};

test('新しい不完全な応答が大きくても先に取得した読取と対象を使って判断できます', async () => {
  const {host, run} = testHost([]);
  const extra = {...read, argumentsJson: '{"id":5}'};
  const complete = '観測'.repeat(530);
  host.plan = readOnly;
  host.invoke = async call =>
    call.argumentsJson === read.argumentsJson
      ? {ok: true, data: complete, truncated: false}
      : {ok: true, data: '断片'.repeat(1700), truncated: true};
  let decisions = 0;
  host.select = async q => {
    if (!decisions++) return JSON.stringify({outcome: 'next', actions: [read, extra], inspection: []});
    const log = readingRows(q);
    assert.deepEqual(
      log.map(r => r.index),
      [1, 2]
    );
    const [first, last] = log;
    assert.equal(last.truncated, true);
    if (first.data !== complete || first.argumentsJson !== read.argumentsJson)
      return JSON.stringify({...finish, outcome: 'blocked'});
    assert.equal(first.omitted, false);
    assert.equal(last.omitted, true);
    assert.equal(last.data, undefined);
    assert.equal(last.argumentsJson, extra.argumentsJson);
    return JSON.stringify(finish);
  };
  const {receipt} = await run();
  assert.equal(receipt.outcome, 'observed');
  assert.equal(receipt.reads, 1);
  assert.equal(receipt.changes, 0);
  assert.equal(decisions, 2);
});

test('対象を特定する引数を載せられないときは結果だけを渡しません', async () => {
  const action = {...read, argumentsJson: JSON.stringify({label: 'x'.repeat(3000)})};
  const {host, questions, run} = testHost([{...start, plan: readOnly, actions: [action]}, finish]);
  host.invoke = async () => ({ok: true, data: 'record'.repeat(1650), truncated: false});
  await run();
  const [row] = readingRows(questions[1]);
  assert.equal(row.omitted, true);
  assert.equal(row.data?.length, undefined);
  assert.equal(row.argumentsJson, action.argumentsJson);
});

test('省略表示自体の長さも含めて操作履歴の上限を守ります', async () => {
  const {host, questions, run} = testHost([{...start, plan: readOnly}, finish]);
  const row = {
    index: 1,
    kind: 'read',
    name: read.name,
    ok: true,
    truncated: false,
    argumentsJson: read.argumentsJson,
    data: '',
    omitted: true
  };
  const data = 'a'.repeat(12600 - Buffer.byteLength(JSON.stringify([row])));
  host.invoke = async () => ({ok: true, data, truncated: false});
  await run();
  const [result] = readingRows(questions[1]);
  assert.equal(result.omitted, true);
  assert.equal(result.data?.length, undefined);
});

test('長い書込の受付結果よりも変更前後の完全な読取を優先します', async () => {
  const {host, run, questions} = testHost([start, act, finish]);
  const invoke = host.invoke;
  host.invoke = async (...args) => {
    const result = await invoke(...args);
    if (!result.ok) return result;
    if (args[2]) return {...result, data: 'ack'.repeat(3750)};
    return {...result, data: JSON.stringify({...JSON.parse(result.data), detail: 'x'.repeat(900)})};
  };
  const {receipt} = await run();
  assert.equal(receipt.outcome, 'confirmed');
  const log = readingRows(questions[2]);
  assert.deepEqual(
    log.map(row => row.omitted),
    [false, false, true, false]
  );
  assert.deepEqual(
    log.filter(row => row.data).map(row => JSON.parse(row.data!).active),
    [false, false, true]
  );
  assert.equal(receipt.calls, 4);
  assert.equal(receipt.confirmed, 1);
});

test('同じ条件の読取は新しい結果を優先し、失敗した要求も元の位置に残します', async () => {
  const actions = [1, 2, 3].map(id => ({name: read.name, argumentsJson: JSON.stringify({id})}));
  const {host, questions, run} = testHost([{...start, plan: readOnly, actions}, finish]);
  host.invoke = async ({argumentsJson}) => {
    const {id} = JSON.parse(argumentsJson);
    if (id === 2) return {ok: false};
    return {ok: true, truncated: false, data: String(id).repeat(7000)};
  };
  await run();
  const log = readingRows(questions[1]);
  assert.deepEqual(
    log.map(r => r.argumentsJson),
    actions.map(a => a.argumentsJson)
  );
  assert.deepEqual(
    log.map(r => r.data?.slice(0, 1)),
    [undefined, undefined, '3']
  );
  assert.deepEqual(
    log.map(r => r.omitted),
    [true, false, false]
  );
});

test('実行担当は許可された確認手段と残りの最低所要枠を見て必要な読取を追加できます', async () => {
  const later = {...read, argumentsJson: '{"id":7}'};
  const step = {outcome: 'next', actions: [later], inspection: [], extension: [{reads: 1, required: []}]};
  const {run, host, questions, state} = testHost([start, step, act, finish]);
  host.writer!.readbacks = [{change: 'activate', reads: ['inspect']}];
  host.limits = {calls: 5, turns: 4, changes: 1};
  const {receipt} = await run();
  assert.equal(receipt.outcome, 'confirmed');
  assert.equal(receipt.revisions, 1);
  assert.equal(state.calls, 5);
  const views = questions.map(q => JSON.parse(q.prompt.split('\n').at(-1)!));
  assert.equal(views[0].canWrite, true);
  assert.deepEqual(views[0].readbacks, [{changes: ['activate'], reads: ['inspect']}]);
  assert.equal(views[2].plan.reads, 2);
  assert.deepEqual(views[2].status.minimum, {calls: 3, turns: 2});
  for (const [i, q] of questions.entries()) {
    const schema = q.format.json_schema.schema;
    assert.equal(schema.required.includes('extension'), i !== 0);
    assert.deepEqual(schema.required, Object.keys(schema.properties));
  }
  assert.doesNotMatch(JSON.stringify(questions), /actor-private|key-private|ticket/);
});
test('確認候補の登録だけでは変更を許可せず、未登録の操作は計画の段階で除外します', async () => {
  for (const missing of [true, false]) {
    const {host, state, run} = testHost([start, act, finish]);
    host.writer!.readbacks = missing ? [] : [{change: 'activate', reads: ['inspect']}];
    host.writer!.approve = () => undefined;
    const {receipt} = await run();
    assert.equal(state.active, false);
    assert.equal(state.calls, missing ? 0 : 1);
    assert.equal(receipt.outcome, missing ? 'infeasible' : 'denied');
  }
});
test('権限がない場合と読取専用の固定計画は判断時にも明示します', async () => {
  for (const situation of ['absent', 'readOnly', 'noBudget']) {
    const {host, questions, run, state} = testHost([start]);
    if (situation === 'absent') delete host.writer;
    if (situation === 'readOnly') host.plan = {reads: 1, changes: 0, required: []};
    if (situation === 'noBudget') host.limits.changes = 0;
    await run();
    assert.equal(state.calls, 0);
    assert.equal(JSON.parse(questions[0].prompt.split('\n').at(-1)!).canWrite, false);
  }
});
