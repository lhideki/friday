import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions} from '../../src/agents/local-actions.ts';
import {explainOperations} from '../../src/runtime/local-operations.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import type {OperationProof} from '../../src/tools/operations/contract.ts';

const read = (id: number) => ({name: 'look', argumentsJson: JSON.stringify({id})});
const edit = (id: number) => ({name: 'enable', argumentsJson: JSON.stringify({active: true, id})});
const information = (id: number) => ({outcome: 'next', actions: [read(id)], inspection: []});
const propose = (id: number, mode = 'perform') => ({
  outcome: 'next',
  actions: [edit(id)],
  inspection: [{mode, read: read(id), targetJson: JSON.stringify({id}), expectedJson: '{"active":true}'}]
});
const finish = {outcome: 'ready', actions: [], inspection: []};
const pair = [propose(1), propose(2), finish];
const idOf = (s: string) => JSON.parse(s).id as number;
const mission = '指定した各項目を有効にしてください。';
function example(steps: unknown[] = pair, changes = 2, reads = 0) {
  const pending = [...steps];
  const views: string[] = [];
  const order: string[] = [];
  const values = new Set<number>();
  const journal = new Map<string, OperationProof>();
  const host: LocalActions = {
    mission,
    limits: {turns: 8, calls: 16, changes: 6},
    tools: [
      {kind: 'change', name: 'enable', signature: 'id,active'},
      {kind: 'read', name: 'look', signature: 'id'}
    ],
    plan: {reads, changes, required: ['enable']},
    select: async ({prompt}) => {
      views.push(prompt);
      return JSON.stringify(pending.shift());
    },
    writer: {
      preflight: 'all',
      principal: 'local',
      readbacks: [{change: 'enable', reads: ['look']}],
      approve: (action, p) => {
        const id = idOf(action.argumentsJson);
        if (
          !p ||
          id !== idOf(p.targetJson) ||
          id !== idOf(p.read.argumentsJson) ||
          p.expectedJson !== '{"active":true}'
        )
          return;
        return {
          target: 'private-target-' + id,
          mode: p.mode,
          read: p.read,
          matches: data => {
            const item = JSON.parse(data);
            return item.id === id && typeof item.active === 'boolean' ? item.active : undefined;
          }
        };
      },
      lookup: ticket => journal.get(ticket)
    },
    invoke: async (action, _, ticket) => {
      const id = idOf(action.argumentsJson);
      order.push(action.name + id);
      if (ticket) {
        values.add(id);
        journal.set(ticket, {
          ticket,
          target: 'private-target-' + id,
          action,
          actor: 'local',
          at: performance.now(),
          committed: true
        });
      }
      return {ok: true, truncated: false, data: JSON.stringify({id, active: values.has(id)})};
    }
  };
  return {host, views, order, values, run: () => runOperations(localActions(host), new AbortController().signal)};
}

test('すべての変更案を先に照合し、未実行の案と実行した変更を分けます', async () => {
  const {views, order, run, host} = example();
  host.limits.turns = 3;
  host.limits.calls = 8;
  const {receipt} = await run();
  assert.deepEqual(order, ['look2', 'look1', 'enable1', 'look1', 'look2', 'enable2', 'look2', 'look1']);
  assert.equal(receipt.outcome, 'confirmed');
  assert.equal(receipt.turns, 3);
  assert.equal(receipt.calls, 8);
  assert.equal(receipt.prepared, 2);
  assert.equal(receipt.preparationReads, 1);
  assert.equal(receipt.confirmed, 2);
  assert.equal(receipt.attributed, 2);
  const {status, events} = JSON.parse(views[1].split('\n').at(-1)!);
  assert.deepEqual(status.prepared, [edit(1)]);
  assert.equal(status.pendingChanges, 1);
  assert.equal(status.minimum.turns, 2);
  assert.equal(status.changes, 0);
  assert.deepEqual(events, []);
  assert.doesNotMatch(JSON.stringify([views, receipt]), /private-target-/);
  assert.doesNotMatch(JSON.stringify(receipt), /enable|look|active/);
});

test('後の対象の引数、検査、重複や中断に問題があれば先の変更も実行しません', async () => {
  for (const step of [
    {...propose(2), inspection: propose(1).inspection},
    {...propose(2), actions: [{...edit(2), argumentsJson: '[]'}]},
    propose(1),
    information(3),
    finish,
    undefined,
    {...information(3), extension: [{reads: 1, required: []}]},
    {...finish, outcome: 'blocked'}
  ]) {
    const {run, order, values} = example([propose(1), step, finish]);
    const {receipt} = await run();
    assert.ok(['denied', 'blocked', 'incomplete'].includes(receipt.outcome));
    assert.equal(receipt.prepared, 1);
    assert.equal(receipt.changes, 0);
    assert.equal(values.size, 0);
    assert.deepEqual(order, []);
  }
});

test('対象、項目、観測の完全性を変更前に確認できなければ停止します', async () => {
  for (const result of [
    {ok: false} as const,
    {ok: true, truncated: true, data: '{"id":2,"active":false}'} as const,
    {ok: true, truncated: false, data: '{"id":1,"active":false}'} as const,
    {ok: true, truncated: false, data: '{"id":2}'} as const
  ]) {
    const {run, host} = example();
    let requests = 0;
    host.invoke = async () => {
      requests++;
      return result;
    };
    const {receipt} = await run();
    assert.equal(receipt.outcome, 'unknown');
    assert.equal(receipt.failedCheck, 'prepare');
    assert.equal(requests, 1);
    assert.equal(receipt.changes, 0);
    assert.match(explainOperations(receipt), /変更案の事前照合/);
  }
});

test('先に読んだ同一対象は事前照合にだけ利用し、変更直前と直後には必ず読み直します', async () => {
  for (const id of [2, 3]) {
    const {run, order, host} = example([information(id), ...pair], 2, 1);
    host.limits.calls = 8;
    const {receipt} = await run();
    assert.equal(receipt.preparationReads, 0);
    if (id === 2) {
      assert.equal(receipt.outcome, 'confirmed');
      assert.deepEqual(order, ['look2', 'look1', 'enable1', 'look1', 'look2', 'enable2', 'look2', 'look1']);
    } else {
      assert.equal(receipt.outcome, 'infeasible');
      assert.equal(receipt.changes, 0);
      assert.deepEqual(order, ['look3']);
      assert.deepEqual(receipt.shortfall, {kind: 'calls', required: 8, available: 7});
    }
  }
});

test('提案後に許可、照合対象、実行条件や読取が変わった場合は変更を開始しません', async () => {
  for (const fault of ['permission', 'target', 'mode', 'probe']) {
    const {run, host, values} = example();
    const grant = host.writer!;
    const approve = grant.approve;
    grant.approve = (a, p, phase) => {
      const rule = approve(a, p, phase);
      if (phase !== 'execute' || !rule) return rule;
      if (fault === 'permission') return;
      if (fault === 'target') return {...rule, target: 'different'};
      if (fault === 'mode') return {...rule, mode: 'ensure'};
      return {...rule, read: read(9)};
    };
    const {receipt} = await run();
    assert.equal(receipt.outcome, 'denied');
    assert.equal(values.size, 0);
    assert.equal(receipt.changes, 0);
  }
});

test('事前照合後に状態が変わった場合、状態指定では変更を省略し実行指定では記録を求めます', async () => {
  for (const mode of ['perform', 'ensure']) {
    const {host, run, order, values} = example([propose(1), propose(2, mode), finish]);
    const invoke = host.invoke;
    host.invoke = async (a, s, t) => {
      if (t && idOf(a.argumentsJson) === 1) values.add(2);
      return invoke(a, s, t);
    };
    const {receipt} = await run();
    assert.equal(receipt.outcome, 'confirmed');
    assert.equal(receipt.already, mode === 'ensure' ? 1 : 0);
    assert.equal(receipt.confirmed, mode === 'ensure' ? 1 : 2);
    assert.equal(order.includes('enable2'), mode === 'perform');
  }
});

test('事前照合が通っても実行中の記録欠落や後続変更による不一致を検出します', async () => {
  for (const fault of ['proof', 'final']) {
    const {host, run, values} = example();
    const invoke = host.invoke;
    if (fault === 'proof') host.writer!.lookup = () => undefined;
    host.invoke = async (a, s, t) => {
      if (t && idOf(a.argumentsJson) === 2) values.delete(1);
      return invoke(a, s, t);
    };
    const {receipt} = await run();
    assert.equal(receipt.outcome, fault === 'proof' ? 'unattributed' : 'different');
    assert.equal(receipt.failedCheck, fault === 'proof' ? 'after' : 'final');
    assert.equal(receipt.changes, fault === 'proof' ? 1 : 2);
  }
});

test('3件以上の提案を無進捗とみなさず、必要な追加照合を含めて枠を確認します', async () => {
  for (const n of [3, 4, 5]) {
    const {run, order, host} = example([...Array.from({length: n}, (_, i) => propose(i + 1)), finish], n);
    host.limits.turns = n + 1;
    const {receipt} = await run();
    if (n === 3) {
      assert.equal(receipt.outcome, 'confirmed');
      assert.equal(receipt.preparationReads, 2);
      assert.equal(receipt.calls, 13);
      assert.equal(receipt.turns, 4);
      assert.equal(receipt.confirmed, 3);
    } else {
      assert.equal(receipt.outcome, 'infeasible');
      assert.deepEqual(receipt.shortfall, {kind: 'calls', required: n === 4 ? 18 : 19, available: 16});
      assert.equal(order.length, 0);
    }
  }
});

test('追加照合の予約は既に実行した検査や通常の変更枠と区別します', async () => {
  const {run, host, order} = example();
  host.limits.calls = 7;
  const {receipt} = await run();
  assert.deepEqual(receipt.demand, {
    hostLimit: 7,
    sessionLimit: 16,
    information: 0,
    changes: 2,
    stateChecks: 4,
    rechecks: 1,
    preparation: 1,
    pages: 0
  });
  assert.equal(receipt.preparationReads, 0);
  assert.deepEqual(order, []);
  assert.match(explainOperations(receipt), /事前照合 1、前後検査 4、最終再照合 1.*ホスト設定 7、実行機能の上限 16/);
});
