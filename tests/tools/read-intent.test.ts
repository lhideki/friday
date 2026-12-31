import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions} from '../../src/agents/local-actions.ts';
import type {OperationProof} from '../../src/tools/operations/contract.ts';
import {runOperations} from '../../src/tools/operations/session.ts';

const tools: LocalActions['tools'] = [
  {name: 'browse', kind: 'read', signature: ''},
  {name: 'lookup', kind: 'read', signature: 'id'},
  {name: 'help', kind: 'describe', signature: 'name'},
  {name: 'set', kind: 'change', signature: 'id,value'}
];
const browse = {name: 'browse', argumentsJson: '{}'};
const lookup = {name: 'lookup', argumentsJson: '{"id":3}'};
const help = {name: 'help', argumentsJson: '{"name":"lookup"}'};
const plan = {reads: 1, changes: 0, fixedLookups: [] as string[], changeTools: [] as string[]};
const open = {plan, actions: [browse], outcome: 'next'};
const search = {outcome: 'next', actions: [lookup], extension: [], focus: [], sources: []};
const ready = {outcome: 'ready', actions: [], extension: [], focus: [], sources: [2]};

async function run(answers: unknown[], options: Partial<LocalActions> = {}) {
  const questions: {
    prompt: string;
    fields: string[];
    status: {pendingRequired: string[]; pendingReads: number};
    plan?: {required: string[]};
  }[] = [];
  const trace: string[] = [];
  const program = localActions({
    mission: '指定した記録の現在の状態を確認します。',
    opening: 'routed',
    selectReadings: 'required',
    guideReads: 'pending',
    limits: {calls: 4, turns: 5, changes: 1},
    tools,
    async select({prompt, format}) {
      const view = JSON.parse(prompt.split('\n').at(-1)!);
      const properties = format.json_schema.schema.properties as Record<string, {properties?: object}>;
      questions.push({
        prompt,
        fields: Object.keys(properties.plan?.properties ?? {}),
        status: view.status,
        plan: view.plan
      });
      const reply = answers.shift();
      if (reply === 'cut') return {incomplete: 'max_output_tokens'};
      return reply === undefined ? undefined : JSON.stringify(reply);
    },
    async invoke(call) {
      trace.push(call.name);
      assert.notEqual(call.name, 'set');
      return {
        ok: true,
        data:
          call.name === 'browse'
            ? '先頭の記録が続きます'
            : call.name === 'help'
              ? '識別番号を指定します'
              : '確認済みの状態',
        truncated: call.name === 'browse'
      };
    },
    ...options
  });
  const {receipt, events} = await runOperations(program, new AbortController().signal);
  return {receipt, events, trace, questions};
}

test('探索候補を固定せず、別の完全な読取を根拠として選べます', async () => {
  const {receipt, events, questions, trace} = await run([open, search, ready]);
  assert.deepEqual(questions[0].fields, ['reads', 'changes', 'fixedLookups', 'changeTools']);
  assert.match(questions[0].prompt, /代替できない/);
  assert.match(questions[0].prompt, /探索/);
  assert.deepEqual(trace, ['browse', 'lookup']);
  assert.deepEqual(questions[1].plan?.required, []);
  assert.equal(questions[1].status.pendingReads, 1);
  assert.equal(questions[2].status.pendingReads, 0);
  assert.equal(receipt.outcome, 'observed');
  assert.equal(receipt.selectedReads, 1);
  assert.equal(events[0].selection, undefined);
  assert.equal(events[1].selection?.length, 1);
});

test('特定の操作を必須にした場合、別の成功や件数では代替できません', async () => {
  const {receipt, trace, questions} = await run([{...open, plan: {...plan, fixedLookups: ['browse']}}, search, ready]);
  assert.deepEqual(trace, ['browse', 'lookup']);
  assert.equal(receipt.outcome, 'incomplete');
  assert.equal(receipt.reads, 1);
  assert.deepEqual(questions[2].status.pendingRequired, ['browse']);
  assert.equal(questions[2].status.pendingReads, 1);
  assert.equal(receipt.selectedReads, undefined);
});

test('指定の説明と読取をいずれも実行し、説明を取得数に含めません', async () => {
  const start = {...open, actions: [help], plan: {...plan, fixedLookups: ['help', 'lookup']}};
  const {receipt, trace, questions} = await run([start, search, ready]);
  assert.deepEqual(trace, ['help', 'lookup']);
  assert.deepEqual(questions[1].plan?.required, ['help', 'lookup']);
  assert.deepEqual(questions[1].status.pendingRequired, ['lookup']);
  assert.equal(receipt.reads, 1);
  assert.equal(receipt.outcome, 'observed');
});

test('経路を固定しなくても最低数は残り、途中切れを根拠にできません', async () => {
  const {receipt} = await run([{...open, plan: {...plan, reads: 2}}, search, ready]);
  assert.equal(receipt.outcome, 'incomplete');
  assert.equal(receipt.requiredReads, 2);
  const cut = await run([open, {...ready, sources: [1]}]);
  assert.equal(cut.receipt.outcome, 'blocked');
  assert.equal(cut.receipt.decision, 'invalid');
});

test('許可されていない変更や、機能の種別違い、旧形式との混在は操作しません', async () => {
  const denied = await run([{...open, plan: {...plan, changes: 1, changeTools: ['set']}}]);
  assert.equal(denied.receipt.shortfall?.kind, 'permission');
  assert.equal(denied.receipt.calls, 0);
  for (const extra of [
    {fixedLookups: ['set']},
    {changes: 1, changeTools: ['help']},
    {fixedLookups: ['none']},
    {changes: 1},
    {changeTools: ['set']},
    {required: ['lookup']}
  ]) {
    const {receipt, trace} = await run([{...open, plan: {...plan, ...extra}}]);
    assert.deepEqual([receipt.outcome, receipt.decision, trace.length], ['blocked', 'invalid', 0]);
  }
  const both = await run([{...open, plan: {...plan, reads: 2, fixedLookups: ['lookup', 'lookup']}}]);
  assert.equal(both.receipt.shortfall?.kind, 'plan');
  assert.equal(both.receipt.calls, 0);
});

test('形式の再判断も1枠ずつ消費し、初回の見送り理由を保持します', async () => {
  const out = await run(['cut', {plan, outcome: 'blocked_input', actions: []}]);
  assert.equal(out.receipt.openingFailure, 'length');
  assert.equal(out.receipt.openingConcern, 'blocked_input');
  assert.equal(out.receipt.turns, 2);
  assert.equal(out.receipt.calls, 0);
  const missing = await run([{plan: {...plan, changes: 1}, outcome: 'blocked_tool', actions: []}]);
  assert.equal(missing.receipt.openingConcern, 'blocked_tool');
  assert.equal(missing.receipt.calls, 0);
  assert.deepEqual(out.questions[0].fields, out.questions[1].fields);
});

test('変更は計画に含めた種類に限り、許可と実行記録と前後確認を別に検査します', async () => {
  const update = {name: 'set', argumentsJson: '{"id":3,"value":1}'};
  const goal = {...plan, changes: 1, fixedLookups: ['lookup'], changeTools: ['set']};
  const propose = {mode: 'perform', read: lookup, targetJson: '{"id":3}', expectedJson: '{"value":1}'};
  for (const actor of ['local', 'other']) {
    let value = 0;
    let entry: OperationProof | undefined;
    const {receipt, questions} = await run(
      [
        {outcome: 'next', plan: goal, actions: [lookup]},
        {outcome: 'next', actions: [update], inspection: [propose], extension: [], focus: []},
        {outcome: 'ready', actions: [], inspection: [], extension: [], focus: []}
      ],
      {
        mission: '指定した記録の値を更新します。',
        writer: {
          principal: 'local',
          readbacks: [{change: 'set', reads: ['lookup']}],
          approve: (op, rule) => {
            assert.deepEqual(op, update);
            assert.deepEqual(rule, propose);
            return {mode: 'perform', target: 'item-3', read: lookup, matches: data => JSON.parse(data).value === 1};
          },
          lookup: () => entry
        },
        async invoke(action, signal, ticket) {
          assert(!signal.aborted);
          if (ticket) {
            assert.deepEqual(action, update);
            entry = {actor, target: 'item-3', ticket, action, at: performance.now(), committed: true};
            value = 1;
          } else assert.deepEqual(action, lookup);
          return {ok: true, data: JSON.stringify({id: 3, value}), truncated: false};
        }
      }
    );
    assert.deepEqual(questions[1].plan?.required, ['lookup', 'set']);
    assert.equal(receipt.changes, 1);
    assert.equal(receipt.outcome, actor === 'local' ? 'confirmed' : 'unattributed');
    assert.equal(receipt.confirmed, Number(actor === 'local'));
    if (actor === 'local') assert.equal(receipt.calls, 4);
  }
});

test('独立した照合候補の一覧がない場合も、初回に挙げなかった変更を承認に回しません', async () => {
  let proposals = 0;
  const {receipt} = await run(
    [
      {outcome: 'plan', plan: {...plan, reads: 0, changes: 2, changeTools: ['set']}, actions: []},
      {
        outcome: 'next',
        actions: [{name: 'another', argumentsJson: '{"id":3}'}],
        extension: [],
        focus: [],
        inspection: []
      }
    ],
    {
      tools: [...tools, {kind: 'change', name: 'another', signature: 'id'}],
      limits: {calls: 12, turns: 5, changes: 2},
      writer: {
        principal: 'local',
        approve() {
          proposals++;
          return undefined;
        },
        lookup: () => undefined
      }
    }
  );
  assert.equal(proposals, 0);
  assert.equal(receipt.calls, 0);
  assert.equal(receipt.decision, 'invalid');
});

test('既存形式とホスト指定の必須機能を置き換えません', async () => {
  const existing = {reads: 1, changes: 0, required: ['browse']};
  const old = await run([{...open, plan: existing}, search, ready], {opening: 'assessed'});
  assert.deepEqual(old.questions[0].fields, ['reads', 'changes', 'required']);
  assert.equal(old.receipt.outcome, 'incomplete');
  const fixed = await run([search, {...ready, sources: [1]}], {plan: existing});
  assert.deepEqual(fixed.questions[0].fields, []);
  assert.deepEqual(fixed.questions[0].plan?.required, ['browse']);
  assert.equal(fixed.receipt.outcome, 'incomplete');
});
