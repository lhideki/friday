import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {explainOperations} from '../../src/runtime/local-operations.ts';

const plan = {reads: 2, changes: 0, required: ['resolve', 'fetch']};
const first = {name: 'resolve', argumentsJson: '{"label":"表示記号"}'};
const second = {name: 'fetch', argumentsJson: '{"key":"X"}'};
const next = {outcome: 'next', plan, actions: [first]};
const finish = {outcome: 'ready', sources: [2], focus: [], actions: [], extension: []};
const empty = {reads: 0, changes: 0, required: []};
function decline(outcome: string, goal = plan) {
  return {outcome, plan: goal, actions: []};
}

async function run(input: unknown[], extra: Partial<LocalActions> = {}) {
  const calls: string[] = [],
    questions: Array<{fields: string[]; prompt: string; choices: string[]}> = [];
  const host = localActions({
    opening: 'assessed',
    selectReadings: 'required',
    mission: '表示記号の現在の状態を確認します。',
    tools: [
      {kind: 'read', name: 'resolve', signature: 'label'},
      {kind: 'read', name: 'fetch', signature: 'key'},
      {kind: 'change', name: 'write', signature: 'key,new'}
    ],
    limits: {calls: 3, turns: 4, changes: 0},
    async invoke(op, _signal, ticket) {
      assert(!ticket);
      calls.push(op.name);
      return {ok: true, data: op.name === 'resolve' ? 'X' : '有効', truncated: false};
    },
    async select({prompt, format}) {
      const schema = format.json_schema.schema;
      const options = schema.properties as Record<string, {enum?: string[]}>;
      questions.push({prompt, fields: Object.keys(options), choices: options.outcome.enum ?? []});
      const request = input.shift();
      if (request === 'cut') return {incomplete: 'max_output_tokens'};
      if (request === 'syntax') return '{';
      return request === undefined ? undefined : JSON.stringify(request);
    },
    ...extra
  });
  const {receipt} = await runOperations(host, new AbortController().signal);
  return {receipt, calls, questions};
}

test('実行可否より先に最小計画を求め、取得できる前提を確認して通常の読取へ移ります', async () => {
  const {receipt, calls, questions} = await run([
    next,
    {outcome: 'next', actions: [second], extension: [], sources: [], focus: []},
    finish
  ]);
  assert.deepEqual([receipt.outcome, receipt.reads, receipt.selectedReads, receipt.turns], ['observed', 2, 1, 3]);
  assert.deepEqual(calls, ['resolve', 'fetch']);
  assert.deepEqual(questions[0].fields, ['plan', 'outcome', 'actions']);
  assert.match(questions[0].prompt, /取得できる前提/);
  assert.doesNotMatch(questions[0].prompt, /実行不能なら blocked/);
  assert(questions[0].choices.includes('blocked_input'));
  assert(!questions[1].choices.includes('blocked_input'));
  assert(!receipt.openingConcern);
});

test('初回の自己申告をホストの判定と区別し、使える機能がないと断定しません', async () => {
  for (const hint of [
    'blocked_input',
    'blocked_tool',
    'blocked_permission',
    'blocked_check',
    'blocked_capacity',
    'blocked_safety'
  ]) {
    const {receipt, calls, questions} = await run([decline(hint), next]);
    assert.deepEqual(
      [receipt.outcome, receipt.decision, receipt.openingConcern, receipt.shortfall],
      ['blocked', 'declined', hint, undefined]
    );
    assert.equal(questions.length, 1);
    assert.deepEqual(calls, []);
    assert.doesNotMatch(explainOperations(receipt), /blocked_|機能が操作一覧にありません|操作枠が不足/);
  }
});

test('明示した機能がなくても申告理由は書き換えず、ホストの制約と別に記録します', async () => {
  const {receipt} = await run([decline('blocked_input', {...plan, required: ['PRIVATE_MISSING']})]);
  assert.equal(receipt.openingConcern, 'blocked_input');
  assert.deepEqual(receipt.shortfall, {kind: 'tool'});
  assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE/);
  const {receipt: none} = await run([decline('blocked', empty)]);
  assert(!none.openingConcern);
  assert.equal(none.decision, 'declined');
});

test('初回の途中切れや構文エラーでは判断枠を消費し、訂正後に見送ったら停止します', async () => {
  for (const input of ['cut', 'syntax']) {
    const {receipt, calls} = await run([input, decline('blocked_check', empty), next]);
    assert.deepEqual([receipt.outcome, receipt.turns, receipt.openingConcern], ['blocked', 2, 'blocked_check']);
    assert.deepEqual(calls, []);
  }
});

test('不正な理由や操作付きの見送り、初回の変更提案を実行しません', async () => {
  for (const input of [
    decline('blocked_PRIVATE'),
    {...next, outcome: 'blocked_input'},
    {...decline('blocked_tool'), reason: 'PRIVATE'},
    {...next, actions: [{name: 'write', argumentsJson: '{}'}]}
  ]) {
    const {receipt, calls} = await run([input, next]);
    assert.equal(receipt.decision, 'invalid');
    assert.deepEqual(calls, []);
    assert(!receipt.openingConcern);
    assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE/);
  }
});

test('後続の判断、固定計画や従来の初回形式に申告欄を追加しません', async () => {
  const later = await run([next, {...finish, sources: [], outcome: 'blocked_input'}]);
  assert(!later.receipt.openingConcern);
  assert.equal(later.receipt.decision, 'invalid');
  assert.deepEqual(later.calls, ['resolve']);
  for (const extra of [{opening: 'compact' as const}, {plan}]) {
    const {receipt, calls, questions} = await run([decline('blocked_input')], extra);
    assert(!questions[0].choices.includes('blocked_input'));
    assert(!receipt.openingConcern);
    assert.deepEqual(calls, []);
  }
});

test('ホストが計画なしや別の停止種別で申告理由を指定しても記録しません', async () => {
  for (const partial of [{decision: 'declined' as const}, {decision: 'invalid' as const, plan}]) {
    const {receipt} = await runOperations(
      {
        tools: [{name: 'resolve', kind: 'read'}],
        limits: {turns: 3, calls: 2, changes: 0},
        choose: async () => ({kind: 'blocked', openingConcern: 'blocked_permission', ...partial}),
        invoke: async () => {
          throw Error('操作はありません。');
        }
      },
      new AbortController().signal
    );
    assert.equal(receipt.outcome, 'invalid');
    assert(!receipt.openingConcern);
    assert.equal(receipt.calls, 0);
  }
});
