import assert from 'node:assert/strict';
import test from 'node:test';
import {explainOperations} from '../../src/runtime/local-operations.ts';
import type {LocalProgram, OperationContext, OperationProof, Writer} from '../../src/tools/operations/contract.ts';
import {runOperations} from '../../src/tools/operations/session.ts';

const read = {name: 'inspect', argumentsJson: '{}'};
const edit = (n: number) => ({name: 'revise', argumentsJson: JSON.stringify({n})});
function mock(count = 2) {
  const state = Array<boolean>(count).fill(false);
  const log = new Map<string, OperationProof>();
  const choices: OperationContext[] = [];
  let issued = 0;
  const writer: Writer = {
    principal: 'local',
    preflight: 'all',
    readbacks: [{change: 'revise', reads: [read.name]}],
    approve(action) {
      const id = JSON.parse(action.argumentsJson).n;
      return {target: 'private-' + id, read, mode: 'perform', matches: data => JSON.parse(data)[id]};
    },
    lookup: key => log.get(key)
  };
  const host: LocalProgram = {
    limits: {calls: 16, turns: 8, changes: 6},
    tools: [
      {name: 'inspect', kind: 'read'},
      {name: 'revise', kind: 'change'},
      {name: 'details', kind: 'describe'}
    ],
    plan: {reads: 1, changes: 2, required: ['inspect', 'revise']},
    writer,
    choose: async c => {
      choices.push(c);
      if (c.pendingReads) return {kind: 'next', actions: [read]};
      if (!c.pendingChanges) return {kind: 'ready'};
      return {kind: 'next', actions: [edit(issued++)]};
    },
    invoke: async (action, _, ticket) => {
      if (!ticket) return {ok: true, truncated: false, data: JSON.stringify(state)};
      const n = JSON.parse(action.argumentsJson).n;
      state[n] = true;
      log.set(ticket, {action, ticket, target: 'private-' + n, at: performance.now(), actor: 'local', committed: true});
      return {ok: true, truncated: false, data: 'ok'};
    }
  };
  return {host, writer, log, choices, run: () => runOperations(host, new AbortController().signal)};
}

test('確認経路の欠落で同時に不足する操作・判断・変更枠を隠さず、未実行の計画を分解します', async () => {
  const {host, writer, run, log, choices} = mock();
  writer.readbacks = [{change: 'revise', reads: []}];
  host.limits = {calls: 9, turns: 4, changes: 2};
  host.plan = {changes: 3, reads: 2, required: ['inspect', 'revise', 'details']};
  const {receipt: r} = await run();
  assert.deepEqual(r.shortfall, {kind: 'readback'});
  assert.deepEqual(r.additionalShortfalls, [
    {kind: 'changes', required: 3, available: 2},
    {kind: 'calls', required: 14, available: 9},
    {kind: 'turns', required: 5, available: 4}
  ]);
  assert(Object.isFrozen(r.additionalShortfalls) && r.additionalShortfalls?.every(Object.isFrozen));
  assert.deepEqual(r.demand, {
    information: 3,
    changes: 3,
    stateChecks: 6,
    rechecks: 2,
    preparation: 0,
    pages: 0,
    hostLimit: 9,
    sessionLimit: 16
  });
  const info = explainOperations(r);
  assert.match(info, /状態確認.*変更枠.*操作枠.*判断枠.*前後検査 6.*最終再照合 2/);
  assert.doesNotMatch(JSON.stringify(r) + info, /revise|private-|inspect/);
  assert.deepEqual([r.calls, r.turns, choices.length, log.size], [0, 0, 0, 0]);
});

test('最初の1件しか選べないときは実際の情報取得数で残りの判断枠を計算します', async () => {
  for (const granted of [false, true]) {
    const {host, writer, run} = mock();
    if (!granted) writer.readbacks = [{change: 'revise', reads: []}];
    delete host.plan;
    host.limits = {calls: 8, turns: 4, changes: 3};
    host.choose = async () => ({
      kind: 'next',
      plan: {reads: 2, changes: 2, required: ['inspect', 'revise']},
      actions: [read]
    });
    const {receipt: r} = await run();
    assert.equal(r.shortfall?.kind, granted ? 'calls' : 'readback');
    const totals = [r.shortfall, ...(r.additionalShortfalls ?? [])];
    assert.deepEqual(totals.slice(-2), [
      {kind: 'calls', required: 9, available: 8},
      {kind: 'turns', required: 5, available: 4}
    ]);
    assert.deepEqual([r.calls, r.turns], [0, 1]);
  }
});

test('拒否時に宣言された計画と不明な機能や矛盾した申告を区別します', async () => {
  for (const kind of ['permission', 'tool', 'plan']) {
    const {host, run} = mock();
    delete host.plan;
    delete host.writer;
    host.limits = {changes: 0, calls: 2, turns: 2};
    host.choose = async () => ({
      kind: 'blocked',
      decision: 'declined',
      plan: {
        reads: 1,
        changes: 1,
        required: kind === 'tool' ? ['absent'] : kind === 'plan' ? ['inspect', 'inspect'] : ['revise']
      }
    });
    const {receipt: r} = await run();
    assert.equal(r.shortfall?.kind, kind);
    assert.equal(r.outcome, 'blocked');
    assert.equal(r.additionalShortfalls?.length ?? 0, kind === 'permission' ? 3 : 0);
    assert.equal(r.calls, 0);
  }
});

test('申告分の予約と実際の事前照合、前後確認、最終再照合を区別します', async () => {
  for (const shared of [false, true]) {
    const {writer, choices, run, log} = mock();
    if (shared) writer.preflight = 'shared';
    const {receipt: r} = await run();
    assert.equal(r.outcome, 'confirmed');
    assert.deepEqual(
      choices.map(c => c.reservation),
      [
        {information: 1, changes: 2, stateChecks: 4, rechecks: 1, maxPreparation: +!shared},
        {information: 0, changes: 2, stateChecks: 4, rechecks: 1, maxPreparation: +!shared},
        {information: 0, changes: 2, stateChecks: 4, rechecks: 1, maxPreparation: +!shared},
        {information: 0, changes: 0, stateChecks: 0, rechecks: 1, maxPreparation: 0}
      ]
    );
    assert.deepEqual(
      choices.map(c => c.minimum?.turns),
      [4, 3, 2, 1]
    );
    assert.deepEqual(r.checkReads, {before: 2, after: 2, final: 1});
    assert(Object.isFrozen(r.checkReads));
    assert.equal(r.preparationReads, 0);
    assert.deepEqual([r.calls, r.reads, r.changes, r.attributed, r.confirmed, log.size], [8, 1, 2, 2, 2, 2]);
  }
});

test('変更後の失敗と変更不要で実行しなかった検査を数えません', async () => {
  for (const skip of [false, true]) {
    const {host, writer, run} = mock();
    host.plan = {reads: 0, changes: 1, required: ['revise']};
    writer.approve = () => ({read, mode: skip ? 'ensure' : 'perform', target: 'private-0', matches: () => skip});
    const {receipt: r} = await run();
    assert.equal(r.outcome, skip ? 'already' : 'different');
    assert.deepEqual(r.checkReads, {before: 1, after: +!skip, final: 0});
    assert.equal(r.calls, skip ? 1 : 3);
    assert.equal(r.confirmed, 0);
  }
});

test('追加の必須読取が判明した際は消費済みと残りの計画を二重計上しません', async () => {
  const {host, run} = mock();
  host.limits = {calls: 9, changes: 2, turns: 4};
  host.choose = async c =>
    c.reads ? {kind: 'next', actions: [read], extend: {reads: 4, required: []}} : {kind: 'next', actions: [read]};
  const {receipt: r} = await run();
  assert.deepEqual(r.shortfall, {kind: 'calls', required: 11, available: 8});
  assert.deepEqual(r.additionalShortfalls, [{kind: 'turns', required: 5, available: 3}]);
  assert.equal(r.revisions, 1);
  assert.equal(r.calls, 1);
  assert.equal(r.demand?.information, 4);
  assert.equal(r.checkReads, undefined);
});

test('事前照合だけを最初の同一読取と兼ね、後続の直前・直後と最後の個別検査を残します', async () => {
  const {host, log, run} = mock(4);
  host.plan = {reads: 0, changes: 4, required: ['revise']};
  host.limits.calls = 15;
  const {receipt: r, events} = await run();
  assert.equal(r.outcome, 'confirmed');
  assert.deepEqual([r.calls, r.changes, r.attributed, r.confirmed, log.size], [15, 4, 4, 4, 4]);
  assert.equal(r.preparationReads, 0);
  assert.equal(r.preparationAtFirst, 3);
  assert.deepEqual(r.checkReads, {before: 4, after: 4, final: 3});
  assert.equal(events.map(e => e.kind[0]).join(''), 'rcr'.repeat(4) + 'rrr');
});

test('先頭と同じ名前・引数の組だけをまとめ、別の照合を実行前に確保します', async () => {
  for (const calls of [11, 12]) {
    const {host, writer, choices, log, run} = mock(3);
    host.plan = {reads: 0, changes: 3, required: ['revise']};
    host.limits.calls = calls;
    const approve = writer.approve;
    writer.approve = (call, phase) => {
      const rule = approve(call, phase)!;
      if (call.argumentsJson === edit(2).argumentsJson) rule.read = {...read, argumentsJson: '{"subset":2}'};
      return rule;
    };
    const {receipt: r, events} = await run();
    assert.deepEqual(
      choices.slice(0, 3).map(x => x.reservation?.maxPreparation),
      [2, 2, 1]
    );
    if (calls === 11) {
      assert.deepEqual(r.shortfall, {kind: 'calls', required: 12, available: 11});
      assert.equal(events.length + log.size, 0);
    } else {
      assert.equal(r.outcome, 'confirmed');
      assert.deepEqual([r.calls, r.preparationReads, r.preparationAtFirst, log.size], [12, 1, 1, 3]);
      assert.deepEqual(
        events.slice(0, 3).map(e => e.call),
        [{...read, argumentsJson: '{"subset":2}'}, read, edit(0)]
      );
    }
  }
});

test('最初の読取で後続の対象を確認できなければ、変更を1件も行いません', async () => {
  for (const result of [
    {ok: true, truncated: true, data: '[false,false]'},
    {ok: true, truncated: false, data: '[false]'},
    {ok: true, truncated: false, data: '[false,null]'},
    {ok: false}
  ] as const) {
    const {host, log, run} = mock();
    host.plan = {reads: 0, changes: 2, required: ['revise']};
    host.limits.calls = 7;
    host.invoke = async op => {
      assert.deepEqual(op, read);
      return result;
    };
    const {receipt: r} = await run();
    assert.equal(r.outcome, 'unknown');
    assert.equal(r.failedCheck, 'prepare');
    assert.deepEqual([r.calls, r.changes, log.size], [1, 0, 0]);
    assert.equal(r.preparationAtFirst, 1);
    assert.deepEqual(r.checkReads, {before: 1, after: 0, final: 0});
  }
});

test('後続の直前の観測や許可が失われたときは、先の事前照合で代用しません', async () => {
  for (const denied of [true, false]) {
    const {host, writer, log, run} = mock();
    host.plan = {reads: 0, changes: 2, required: ['revise']};
    host.limits.calls = 7;
    const invoke = host.invoke,
      approve = writer.approve;
    let reads = 0;
    writer.approve = (call, phase) =>
      denied && phase === 'execute' && call.argumentsJson === edit(1).argumentsJson ? undefined : approve(call, phase);
    host.invoke = async (...args) => {
      if (args[0].name === read.name && ++reads === 3) return {ok: true, truncated: false, data: '[true]'};
      return invoke(...args);
    };
    const {receipt: r} = await run();
    assert.equal(r.outcome, denied ? 'denied' : 'unknown');
    assert.deepEqual([log.size, r.confirmed, r.attributed, reads], [1, 1, 1, denied ? 2 : 3]);
    assert.equal(r.failedCheck, denied ? undefined : 'before');
  }
});

test('最初の読取を兼ねた場合も最終再照合で先行対象の変化を検出します', async () => {
  const {host, log, run} = mock();
  host.plan = {reads: 0, changes: 2, required: ['revise']};
  host.limits.calls = 7;
  const invoke = host.invoke;
  let reads = 0;
  host.invoke = async (...args) => {
    if (args[0].name === read.name && ++reads === 5) return {ok: true, truncated: false, data: '[false,true]'};
    return invoke(...args);
  };
  const {receipt: r} = await run();
  assert.equal(r.outcome, 'different');
  assert.equal(r.failedCheck, 'final');
  assert.deepEqual([log.size, r.calls, r.confirmed, r.attributed], [2, 7, 2, 2]);
});
