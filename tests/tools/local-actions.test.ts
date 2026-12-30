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
    window?: 'not_found' | 'no_room' | {start: number; end: number; data: string; excerpt: boolean};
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

function focusOn(index: number, find = '', from = 0) {
  return {index, find, from};
}
const review = {...finish, outcome: 'review', focus: [focusOn(1, '開示欄')]};
const beginReading = {...start, plan: readOnly};

test('入力にない複数の箇所を操作の再送なしで再表示し、原文で確認できた位置だけを渡します', async () => {
  const actions = [1, 2, 3].map(id => ({...read, argumentsJson: JSON.stringify({id})}));
  const pages = actions.map((_, i) => '開示欄(旧)' + '📎記録\u0001'.repeat(1450) + '開示欄' + i + '追記'.repeat(120));
  const focus = [focusOn(1, '開示欄', 1), focusOn(2, '開示欄1'), focusOn(3, '', 5810)];
  const {host, questions, run} = testHost([
    {...beginReading, actions, plan: {...readOnly, reads: 3}},
    {...review, focus},
    {...finish, focus}
  ]);
  host.limits = {calls: 3, turns: 3, changes: 0};
  let index = 0;
  host.invoke = async () => ({ok: true, truncated: false, data: pages[index++]});
  const {receipt, events} = await run();
  assert.equal(receipt.outcome, 'observed');
  assert.deepEqual([receipt.turns, receipt.calls, receipt.reads, receipt.reviews], [3, 3, 3, 1]);
  assert.ok(readingRows(questions[1]).every(r => r.omitted && !r.truncated));
  assert.equal(questions[1].format.json_schema.schema.required.includes('focus'), true);
  for (const [i, row] of readingRows(questions[2]).entries()) {
    assert.equal(row.omitted, true);
    assert.equal(row.argumentsJson, actions[i].argumentsJson);
    assert.equal(row.data, undefined);
    const part = row.window;
    assert.ok(part && typeof part === 'object' && part.excerpt);
    assert.equal(part.data, Array.from(pages[i]).slice(part.start, part.end).join(''));
    assert.ok(part.data.includes('開示欄' + i));
    assert.ok(part.data.isWellFormed());
    assert.ok(part.start <= events[i].focus! && events[i].focus! < part.end);
  }
  assert.doesNotMatch(JSON.stringify(receipt), /開示欄|記録|find/);
});

test('取得時に切れた部分は手がかりに限り、見つからない値を捏造せず別の完全な読取で補います', async () => {
  const narrow = {...read, argumentsJson: '{"id":5}'};
  const miss = {...review, focus: [focusOn(1, 'PRIVATE_MISSING')]};
  const {host, run, questions} = testHost([
    beginReading,
    miss,
    review,
    {...start, plan: undefined, actions: [narrow]},
    {...finish, focus: [focusOn(2)]}
  ]);
  host.limits = {calls: 2, turns: 5, changes: 0};
  host.invoke = async a =>
    a.argumentsJson === read.argumentsJson
      ? {ok: true, truncated: true, data: '明細'.repeat(3100) + '開示欄 5'}
      : {ok: true, truncated: false, data: '明細 5 完全'};
  const {receipt, events} = await run();
  assert.equal(receipt.outcome, 'observed');
  assert.deepEqual([receipt.calls, receipt.reads, receipt.reviews], [2, 1, 2]);
  assert.equal(readingRows(questions[2])[0].window, 'not_found');
  assert.doesNotMatch(JSON.stringify({questions, events, receipt}), /PRIVATE_MISSING/);
  const [row] = readingRows(questions[3]);
  assert.equal(row.truncated, true);
  assert.ok(row.window && typeof row.window === 'object' && row.window.data.includes('開示欄'));
  assert.equal(JSON.parse(questions[3].prompt.split('\n').at(-1)!).status.pendingReads, 1);
  assert.equal(events[0].focus, undefined);
});

test('再表示で権限や実績を増やさず、最後の判断と未実行の変更に必要な枠を守ります', async () => {
  for (const extra of [
    {...review, actions: [change]},
    {...review, inspection: [inspection]},
    {...review, extension: [{reads: 1, required: []}]},
    {...review, focus: []},
    {...review, focus: [focusOn(1), focusOn(1)]},
    {...review, focus: [focusOn(2)]},
    {...review, focus: [focusOn(1, '', -1)]},
    {...act, focus: [focusOn(1)]}
  ]) {
    const {run, state} = testHost([start, extra, act, finish]);
    assert.ok(['invalid', 'blocked'].includes((await run()).receipt.outcome));
    assert.equal(state.calls, 1);
    assert.equal(state.active, false);
  }
  const {run, host, state} = testHost([start, review, act, finish]);
  host.limits.turns = 3;
  const {receipt} = await run();
  assert.equal(receipt.outcome, 'infeasible');
  assert.deepEqual(receipt.shortfall, {kind: 'turns', required: 2, available: 1});
  assert.equal(state.calls, 1);
  const stalled = testHost([beginReading, review, review, finish]);
  assert.equal((await stalled.run()).receipt.outcome, 'stalled');
  assert.equal(stalled.state.calls, 1);
});

test('途中切れ、変更の受付、存在しない箇所を回答の根拠として選べません', async () => {
  for (const situation of ['truncated', 'ack', 'missing']) {
    const focus = [focusOn(situation === 'ack' ? 3 : 1, situation === 'missing' ? 'unknown' : '')];
    const {host, run} = testHost([start, act, {...finish, focus}]);
    if (situation === 'truncated') {
      const invoke = host.invoke;
      let count = 0;
      host.invoke = async (...args) =>
        ++count === 1 ? {ok: true, truncated: true, data: 'fragment'} : invoke(...args);
      // A separate complete read fulfills the plan; the partial one is still ineligible.
      const select = host.select;
      host.select = async (...args) => {
        const text = await select(...args);
        assert.ok(typeof text === 'string');
        const next = JSON.parse(text);
        if (next.plan) next.actions.push({...read, argumentsJson: '{"id":5}'});
        return JSON.stringify(next);
      };
    }
    const {receipt} = await run();
    assert.equal(receipt.outcome, 'incomplete');
    assert.equal(receipt.confirmed, 1);
  }
});

test('再表示で引数が大きすぎれば対象と抜粋を切り離さず、短い結果の内容は保持します', async () => {
  const long = {...read, argumentsJson: JSON.stringify({id: '長'.repeat(2200)})};
  const actions = [long, read, {...read, argumentsJson: '{"id":9}'}];
  const focus = actions.map((_, i) => focusOn(i + 1));
  const {host, run, questions} = testHost([{...beginReading, actions}, {...review, focus}, finish]);
  host.invoke = async a => ({
    ok: true,
    truncated: false,
    data: a.argumentsJson === long.argumentsJson ? 'NO_RESULT_ALONE' : a.argumentsJson
  });
  const {receipt} = await run();
  assert.equal(receipt.outcome, 'observed');
  const [one, ...others] = readingRows(questions[2]);
  assert.equal(one.window, 'no_room');
  assert.equal(one.omitted, true);
  assert.doesNotMatch(questions[2].prompt, /NO_RESULT_ALONE/);
  for (const row of others) {
    assert.equal(row.omitted, false);
    assert.ok(row.window && typeof row.window === 'object' && !row.window.excerpt);
    assert.equal(row.window.data, row.argumentsJson);
  }
});

test('文字数表示のために対象と本文をちょうど収納できる読取を落としません', async () => {
  const base = {
    index: 1,
    kind: 'read',
    name: read.name,
    ok: true,
    truncated: false,
    argumentsJson: read.argumentsJson,
    data: '',
    omitted: false
  };
  const n = 12600 - Buffer.byteLength(JSON.stringify([base]));
  const {host, run, questions} = testHost([beginReading, finish]);
  host.invoke = async () => ({ok: true, data: 'r'.repeat(n), truncated: false});
  await run();
  const [entry] = readingRows(questions[1]);
  assert.equal(entry.omitted, false);
  assert.equal(entry.argumentsJson, read.argumentsJson);
  assert.equal(entry.data?.length, n);
});

test('不正な応答や判断の欠落と、判断担当が続行を見送った場合を区別します', async () => {
  for (const [input, expected] of [
    [undefined, 'unavailable'],
    ['PRIVATE_INVALID', 'invalid'],
    [{...finish, outcome: 'blocked'}, 'declined']
  ] as const) {
    const {run, state} = testHost([start, input]);
    const {receipt} = await run();
    assert.equal(receipt.outcome, 'blocked');
    assert.equal(receipt.decision, expected);
    assert.equal(receipt.shortfall, undefined);
    assert.equal(state.calls, 1);
    assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE/);
  }
});
test('初回の見送りでも提示された計画の不足を確認し、実行せず理由だけを返します', async () => {
  const first = {...finish, outcome: 'blocked', plan: {...fixed, required: ['PRIVATE_TOOL']}};
  const {run, state} = testHost([first]);
  const {receipt} = await run();
  assert.equal(receipt.outcome, 'blocked');
  assert.equal(receipt.decision, 'declined');
  assert.deepEqual(receipt.shortfall, {kind: 'tool'});
  assert.ok(Object.isFrozen(receipt.shortfall));
  assert.equal(receipt.requiredChanges, 1);
  assert.equal(state.calls, 0);
  assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE/);
});

const short = {outcome: 'next', plan: fixed, actions: [read]};
const onlyRead = {...short, plan: {reads: 1, changes: 0, required: [read.name]}};
const prepare = {outcome: 'plan', plan: {reads: 0, changes: 1, required: [change.name]}, actions: []};

test('短い初回判断では検査の提案を切り離し、読取は最大1件にします', async () => {
  const {host, questions, run, state} = testHost([short, act, finish]);
  host.opening = 'compact';
  const {receipt} = await run();
  assert.equal(receipt.outcome, 'confirmed');
  assert.equal(receipt.turns, 3);
  assert.equal(state.calls, 4);
  assert.deepEqual(questions[0].format.json_schema.schema.required, ['outcome', 'plan', 'actions']);
  assert.ok(questions[1].format.json_schema.schema.required.includes('inspection'));
  assert.equal(receipt.openingFailure, undefined);
  assert.equal(receipt.confirmed, 1);
});

test('情報取得の要らない変更でも別の判断と前後照合を省略しません', async () => {
  for (const turns of [2, 3]) {
    const {host, state, run, questions} = testHost([prepare, act, finish]);
    host.opening = 'compact';
    host.limits.turns = turns;
    const {receipt} = await run();
    assert.equal(receipt.outcome, turns === 2 ? 'infeasible' : 'confirmed');
    assert.equal(state.calls, turns === 2 ? 0 : 3);
    assert.equal(questions.length, turns === 2 ? 1 : 3);
    if (turns === 2) assert.deepEqual(receipt.shortfall, {kind: 'turns', required: 2, available: 1});
  }
});

test('精算済みの構文エラーと明示的な途中終了を識別し、新しい初回判断を1回だけ枠内で行います', async () => {
  for (const reason of ['syntax', 'length']) {
    const {host, state, run, questions} = testHost([onlyRead, finish]);
    host.opening = 'compact';
    host.limits.turns = 3;
    const select = host.select;
    let charges = 0;
    host.select = async (q, s) => {
      charges++;
      if (charges === 1)
        return reason === 'length' ? {incomplete: 'max_output_tokens'} : '{"actions":[{"name":"NEVER_REPLAY';
      return select(q, s);
    };
    const {receipt} = await run();
    assert.equal(receipt.outcome, 'observed');
    assert.equal(receipt.openingFailure, reason);
    assert.equal(charges, 3);
    assert.equal(receipt.turns, 3);
    assert.equal(receipt.calls, 1);
    assert.equal(state.calls, 1);
    const retry = JSON.parse(questions[0].prompt.split('\n').at(-1)!);
    assert.equal(retry.remainingDecisions, 2);
    assert.equal(retry.status.openingFailure, reason);
    assert.deepEqual(retry.events, []);
    assert.doesNotMatch(JSON.stringify([questions, receipt]), /NEVER_REPLAY/);
  }
});

test('再判断の余裕がないときや再度の不正、予算の拒否では何も実行しません', async () => {
  for (const [turns, next, expected] of [
    [2, onlyRead, 'invalid'],
    [5, '{', 'invalid'],
    [5, undefined, 'unavailable']
  ] as const) {
    const {host, run, state, questions} = testHost(['{', next, onlyRead, finish]);
    host.opening = 'compact';
    host.limits.turns = turns;
    const {receipt} = await run();
    assert.equal(receipt.outcome, 'blocked');
    assert.equal(receipt.decision, expected);
    assert.equal(receipt.openingFailure, 'syntax');
    assert.equal(questions.length, turns === 2 ? 1 : 2);
    assert.equal(state.calls, 0);
  }
});

test('欠落、拒否、形式や権限の違反、変更の直送は再判断の対象にしません', async () => {
  for (const first of [
    undefined,
    '',
    ' '.repeat(10),
    'x'.repeat(24001),
    {...short, actions: [], outcome: 'blocked'},
    start,
    {...short, actions: [change]},
    {...short, actions: [read, read]},
    {...short, actions: [{...read, argumentsJson: 'not-json'}]},
    {...short, actions: [{...read, name: 'unknown'}]},
    {...prepare, plan: fixed},
    {...short, extra: true}
  ]) {
    const {host, run, state, questions} = testHost([first, short, act, finish]);
    host.opening = 'compact';
    const {receipt} = await run();
    assert.ok(['invalid', 'blocked', 'denied'].includes(receipt.outcome));
    assert.equal(receipt.openingFailure, undefined);
    assert.equal(questions.length, 1);
    assert.equal(state.calls, 0);
  }
});

test('事前の固定計画と読取・変更の実行後は構文不正でも再送しません', async () => {
  for (const phase of ['fixed', 'read', 'change']) {
    const {host, run, state, questions} = testHost([
      ...(phase === 'fixed' ? [] : phase === 'read' ? [short] : [short, act]),
      '{',
      act,
      finish
    ]);
    host.opening = 'compact';
    if (phase === 'fixed') host.plan = fixed;
    const {receipt} = await run();
    assert.equal(receipt.decision, 'invalid');
    assert.equal(receipt.openingFailure, undefined);
    assert.equal(questions.length, phase === 'fixed' ? 1 : phase === 'read' ? 2 : 3);
    assert.equal(state.calls, phase === 'fixed' ? 0 : phase === 'read' ? 1 : 4);
    assert.equal(receipt.changes, phase === 'change' ? 1 : 0);
  }
});

test('精算未確定の例外や中止では新たな判断を求めません', async () => {
  for (const abort of [false, true]) {
    const {host, state} = testHost([]);
    const c = new AbortController();
    host.opening = 'compact';
    let requests = 0;
    host.select = async () => {
      requests++;
      if (!abort) throw Error('settlement');
      c.abort();
      return '{';
    };
    await assert.rejects(
      runOperations(localActions(host), c.signal),
      abort ? {name: 'AbortError'} : {message: 'settlement'}
    );
    assert.equal(requests, 1);
    assert.equal(state.calls, 0);
  }
});

test('初回は最終判断と検査を確保してから、残りの情報取得枠を変更数別に示します', async () => {
  const {host, run, questions} = testHost(['{', onlyRead, finish]);
  host.opening = 'compact';
  host.limits = {calls: 16, changes: 6, turns: 5};
  host.writer!.preflight = 'all';
  host.writer!.inspection = 'existing-fields';
  const {receipt} = await run();
  assert.equal(receipt.outcome, 'observed');
  const [a, b, c] = questions.map(q => JSON.parse(q.prompt.split('\n').at(-1)!));
  assert.deepEqual(a.capacity[0], {changes: 0, protectedCalls: 0, extraChecks: 0, maxInformation: 10});
  assert.deepEqual(a.capacity[2], {changes: 2, protectedCalls: 7, extraChecks: 1, maxInformation: 4});
  assert.equal(a.capacity[3].maxInformation, 1);
  assert.equal(a.capacity[4].maxInformation, null);
  assert.equal(a.capacity[5].protectedCalls, 19);
  assert.equal(a.capacity[5].maxInformation, null);
  assert.equal(b.capacity[2].maxInformation, 1);
  assert.equal(b.capacity[3].maxInformation, null);
  assert.equal(c.capacity, undefined);
  assert.match(questions[0].prompt, /既存の対象/);
  assert.doesNotMatch(questions[2].prompt, /既存の対象/);
});

test('初回の情報取得が少ないとき、残りの判断で必須分が揃わなければ送信しません', async () => {
  for (const first of [read, {name: 'details', argumentsJson: '{}'}]) {
    const {host, state, run} = testHost([
      {...onlyRead, actions: [first], plan: {...onlyRead.plan, reads: first === read ? 2 : 1}},
      finish
    ]);
    host.opening = 'compact';
    host.limits.turns = 2;
    host.tools = [...host.tools, {name: 'details', kind: 'describe', signature: ''}];
    const {receipt} = await run();
    assert.equal(receipt.outcome, 'infeasible');
    assert.deepEqual(receipt.shortfall, {kind: 'turns', required: 3, available: 2});
    assert.equal(state.calls, 0);
  }
});

test('読取専用の場で変更案の余地を表示せず、実行権限も追加しません', async () => {
  const {host, questions, state, run} = testHost([prepare, act, finish]);
  host.opening = 'compact';
  delete host.writer;
  const {receipt} = await run();
  assert.equal(receipt.outcome, 'infeasible');
  assert.deepEqual(receipt.shortfall, {kind: 'permission'});
  const first = JSON.parse(questions[0].prompt.split('\n').at(-1)!);
  assert.equal(first.canWrite, false);
  assert.deepEqual(
    first.capacity.map((row: {changes: number}) => row.changes),
    [0]
  );
  assert.equal(state.calls, 0);
});

test('操作枠の不足時は提示された情報取得と変更・検査分を分けて計上します', async () => {
  for (const reads of [0, 7]) {
    const {host, run, state} = testHost([{...prepare, plan: {...prepare.plan, changes: 5, reads}, outcome: 'blocked'}]);
    host.opening = 'compact';
    host.limits = {calls: 16, changes: 6, turns: 8};
    const {receipt} = await run();
    assert.equal(receipt.outcome, 'blocked');
    assert.deepEqual(receipt.shortfall, {kind: 'calls', required: 19 + reads, available: 16});
    assert.deepEqual(receipt.demand, {
      hostLimit: 16,
      sessionLimit: 16,
      information: reads,
      changes: 5,
      stateChecks: 10,
      rechecks: 4,
      preparation: 0,
      pages: 0
    });
    assert.ok(Object.isFrozen(receipt.demand));
    assert.equal(state.calls, 0);
  }
});
