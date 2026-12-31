import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import type {Choice, OperationContext, OperationPlan} from '../../src/tools/operations/contract.ts';

const lookup = (n: number, name = 'lookup') => ({name, argumentsJson: JSON.stringify({n})});
const read = (n: number, name?: string) => ({
  outcome: 'next',
  actions: [lookup(n, name)],
  sources: [],
  focus: [],
  extension: []
});
const ready = (...sources: number[]) => ({outcome: 'ready', sources, focus: []});
const extra = {reads: 1, required: ['verify']};
const discarded = {
  ...read(861, 'verify'),
  extension: [extra],
  focus: [{index: 1, from: 0, find: 'NOT_IN_SAMPLE'}]
};
const conflict = {...discarded, focus: [], sources: [1]};
const start = {reads: 1, changes: 0, required: ['lookup']};
const kinds = [
  {name: 'lookup', kind: 'read', signature: 'n'},
  {name: 'verify', kind: 'read', signature: 'n'},
  {name: 'write', kind: 'change', signature: 'n'},
  {name: 'details', kind: 'describe', signature: 'n'}
] as const;
const limits = {turns: 4, calls: 2, changes: 0};
async function run(steps: unknown[], override: Partial<LocalActions> = {}) {
  const prompts: string[] = [],
    calls: number[] = [];
  const program = localActions({
    mission: '台帳と直近の確認記録を照合してください。',
    plan: start,
    limits,
    tools: [...kinds],
    guideReads: 'routes',
    offerRead: 'feasible',
    selectReadings: 'required',
    reconsiderRead: 'keep-required',
    async select({prompt}) {
      prompts.push(prompt);
      return JSON.stringify(steps.shift());
    },
    async invoke(call) {
      const n = JSON.parse(call.argumentsJson).n;
      calls.push(n);
      return {ok: true, truncated: n === 18, data: '確認値' + n};
    },
    ...override
  });
  const result = await runOperations(program, new AbortController().signal);
  return {...result, prompts, calls, views: prompts.map(p => JSON.parse(p.split('\n').at(-1)!))};
}

test('訂正時も追加の最低読取と機能名を保持し、破棄した提案は実行も転送もしません', async () => {
  for (const proposal of [discarded, conflict]) {
    const {receipt: r, calls, prompts, views, events} = await run([read(1), proposal, read(3, 'verify'), ready(1, 2)]);
    assert.deepEqual(
      [r.outcome, r.calls, r.turns, r.revisions, r.requiredReads, r.selectedReads],
      ['observed', 2, 4, 1, 2, 2]
    );
    assert.deepEqual(calls, [1, 3]);
    assert.equal(r.readCorrection, proposal === discarded ? 'focus' : 'sources');
    assert.deepEqual(views[2].plan, {reads: 2, changes: 0, required: ['lookup', 'verify']});
    assert.deepEqual(views[2].status.pendingRequired, ['verify']);
    assert.equal(views[2].status.pendingReads, 1);
    assert.equal(views[2].status.extensionKept, true);
    assert.equal(views[3].status.extensionKept, undefined);
    assert.equal(views[3].remainingDecisions, 1);
    assert.match(prompts[2], /追加の必須条件/);
    assert.doesNotMatch(JSON.stringify({prompts, r, events}), /NOT_IN_SAMPLE|861/);
  }
});

test('追加条件を満たさず元の読取だけで完了することはできません', async () => {
  for (const next of [
    ready(1),
    read(2),
    read(18, 'verify'),
    discarded,
    {outcome: 'blocked', sources: [], focus: [], actions: [], extension: []}
  ]) {
    const {receipt: r, calls} = await run([read(1), discarded, next, ready(1)]);
    assert.notEqual(r.outcome, 'observed');
    assert.equal(r.selectedReads, undefined);
    assert.equal(r.requiredReads, 2);
    assert.equal(r.revisions, 1);
    assert.ok(!calls.includes(861));
    assert.ok(r.turns <= 4 && r.calls <= 2);
  }
});

test('既に最低数を超えた実績から必要数を加算し、訂正済みの条件を二重計上しません', async () => {
  const {
    receipt: r,
    calls,
    views
  } = await run([read(1), read(2), discarded, read(3, 'verify'), ready(2, 3)], {
    limits: {...limits, turns: 5, calls: 3}
  });
  assert.deepEqual([r.outcome, r.requiredReads, r.revisions, r.turns], ['observed', 3, 1, 5]);
  assert.equal(views[3].status.pendingReads, 1);
  assert.deepEqual(calls, [1, 2, 3]);
});

test('訂正で既に消費した判断を戻さず、追加後の必要枠と最終判断を検査します', async () => {
  for (const [kind, count] of [
    ['turns', 3],
    ['calls', 1]
  ] as const) {
    const {receipt: r, calls} = await run([read(1), discarded, ready(1)], {limits: {...limits, [kind]: count}});
    assert.equal(r.outcome, 'infeasible');
    assert.deepEqual(r.shortfall, {kind, required: kind === 'turns' ? 2 : 1, available: kind === 'turns' ? 1 : 0});
    assert.equal(r.turns, 2);
    assert.equal(r.requiredReads, 2);
    assert.deepEqual(calls, [1]);
  }
});

test('明示的な許可がなければ追加条件を伴う操作案を訂正しません', async () => {
  for (const mode of [undefined, 'once', 'followup', 'through-final'] as const) {
    const {receipt: r, calls} = await run([read(1), discarded, read(3, 'verify'), ready(2)], {reconsiderRead: mode});
    assert.equal(r.decision, 'invalid');
    assert.equal(r.revisions, undefined);
    assert.deepEqual(calls, [1]);
  }
});

test('未許可の要求、未知の読取、権限の変更、計画の矛盾を訂正で隠しません', async () => {
  for (const bad of [
    {...discarded, actions: [lookup(861, 'write')]},
    {...discarded, actions: [lookup(861, 'unknown')]},
    {...discarded, actions: [{name: 'lookup', argumentsJson: '{'}]},
    {...discarded, focus: [{index: 2, from: 0, find: ''}]},
    ...['lookup', 'write', 'absent'].map(name => ({...discarded, extension: [{reads: 1, required: [name]}]})),
    {...discarded, extension: [{reads: 0, required: []}]},
    {...discarded, extension: [{reads: 1, required: ['verify', 'verify']}]}
  ]) {
    const {receipt: r, calls} = await run([read(1), bad, read(3, 'verify'), ready(1, 2)]);
    assert.equal(r.turns, 2);
    assert.equal(r.selectedReads, undefined);
    assert.deepEqual(calls, [1]);
  }
});

test('読取専用の訂正は一度だけで、行った変更や提案を繰り返しません', async () => {
  const {calls, receipt: r} = await run([read(1), discarded, conflict, read(3, 'verify'), ready(2)], {
    limits: {...limits, turns: 6, calls: 5}
  });
  assert.deepEqual([r.turns, r.revisions, r.decision], [3, 1, 'invalid']);
  assert.deepEqual(calls, [1]);
});

test('ホスト独自の判断も、変更計画や実績のない操作に追加条件付きの訂正を要求できません', async () => {
  for (const plan of [start, {...start, changes: 1, required: ['lookup', 'write']}] satisfies OperationPlan[]) {
    const seen: OperationContext[] = [];
    const result = await runOperations(
      {
        limits: {turns: 6, calls: 8, changes: 1},
        plan,
        tools: kinds.map(({name, kind}) => ({name, kind})),
        reconsiderRead: 'keep-required',
        writer: {principal: 'actor', approve: () => undefined, lookup: () => undefined},
        async choose(ctx): Promise<Choice> {
          seen.push(ctx);
          if (plan.changes && ctx.turns === 1) return {kind: 'next', actions: [lookup(1)]};
          return {kind: 'reconsiderRead', reason: 'focus', extend: extra};
        },
        async invoke() {
          return {ok: true, data: '観測', truncated: false};
        }
      },
      new AbortController().signal
    );
    assert.equal(seen.length, plan.changes ? 2 : 1);
    assert.equal(result.receipt.revisions, undefined);
    assert.equal(result.receipt.changes, 0);
    assert.equal(result.receipt.decision, 'invalid');
  }
});

test('必須の説明だけを加えた場合も、要求先を省略した完了を拒否します', async () => {
  const ask = {...discarded, extension: [{reads: 0, required: ['details']}]};
  const done = await run([read(1), ask, read(2, 'details'), ready(1)]);
  assert.deepEqual([done.receipt.outcome, done.receipt.reads, done.receipt.requiredReads], ['observed', 1, 1]);
  assert.deepEqual(done.calls, [1, 2]);
  assert.deepEqual(done.views[2].status.pendingRequired, ['details']);
  const early = await run([read(1), ask, ready(1)]);
  assert.notEqual(early.receipt.outcome, 'observed');
  assert.equal(early.receipt.selectedReads, undefined);
});

test('変更計画と未取得の根拠を使わず、必要数を満たす場合も最終判断がない提案には進みません', async () => {
  const proposal = {...discarded, extension: [{reads: 4, required: []}]};
  const outcome = await run([read(1), proposal, read(2)], {limits: {calls: 8, turns: 4, changes: 0}});
  assert.deepEqual(outcome.receipt.shortfall, {kind: 'turns', required: 3, available: 2});
  assert.deepEqual(outcome.calls, [1]);
  const noAction = await run([read(1), {...discarded, actions: []}, read(2, 'verify')]);
  assert.deepEqual([noAction.receipt.decision, noAction.receipt.revisions], ['invalid', undefined]);
});
