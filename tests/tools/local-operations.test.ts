import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  Choice,
  LocalProgram,
  Operation,
  OperationProof,
  OperationPlan
} from '../../src/tools/operations/contract.ts';
import {fulfilled, runOperations} from '../../src/tools/operations/session.ts';

const op = (name: string, args: object = {}) => ({name, argumentsJson: JSON.stringify(args)});
const read = op('inspect', {id: 'a'});
const write = op('set', {id: 'a', value: true});
const next = (...actions: Operation[]): Choice => ({kind: 'next', actions});
const plan: OperationPlan = {changes: 1, reads: 0, required: ['set']};
const ready: Choice = {kind: 'ready'};
const run = (host: LocalProgram) => runOperations(host, new AbortController().signal);

function fixture(choices: Choice[] = [next(write), ready]) {
  const state = new Map([
    ['a', false],
    ['b', false]
  ]);
  const history = new Map<string, OperationProof>();
  const calls: string[] = [];
  const host: LocalProgram = {
    tools: [
      {name: 'inspect', kind: 'read'},
      {name: 'detail', kind: 'describe'},
      {name: 'set', kind: 'change'}
    ],
    limits: {turns: 8, calls: 16, changes: 6},
    plan,
    choose: async () => choices.shift() ?? ready,
    writer: {
      principal: 'local',
      approve: action => {
        const {id, value} = JSON.parse(action.argumentsJson);
        return state.has(id) && value === true
          ? {
              target: id,
              mode: 'ensure',
              read: op('inspect', {id}),
              matches: data => {
                const result = JSON.parse(data);
                return result.id === id && typeof result.value === 'boolean' ? result.value : undefined;
              }
            }
          : undefined;
      },
      lookup: ticket => history.get(ticket)
    },
    invoke: async (action, _, ticket) => {
      calls.push(action.name);
      const {id, value} = JSON.parse(action.argumentsJson);
      if (action.name === 'set' && ticket) {
        state.set(id, value);
        history.set(ticket, {ticket, actor: 'local', target: id, action, at: performance.now(), committed: true});
      }
      return {ok: true, truncated: false, data: JSON.stringify({id, value: state.get(id)})};
    }
  };
  return {host, calls, state, history};
}

test('操作の受付、本人の実行記録、対象の独立した再読取を別々に検証します', async () => {
  const {host, calls, state, history} = fixture();
  const {receipt, events} = await run(host);
  assert.deepEqual(calls, ['inspect', 'set', 'inspect']);
  assert.equal(state.get('a'), true);
  assert.equal(history.size, 1);
  assert.equal(events.length, 3);
  assert.equal(receipt.outcome, 'confirmed');
  assert.equal(receipt.accepted, 1);
  assert.equal(receipt.attributed, 1);
  assert.equal(receipt.confirmed, 1);
  assert.equal(receipt.reads, 0);
  assert.doesNotMatch(JSON.stringify(receipt), /local|inspect|ticket|argumentsJson|value/);
});
test('既に目的を満たす状態では冪等な変更を省略します', async () => {
  const {host, calls, state, history} = fixture();
  state.set('a', true);
  const {receipt} = await run(host);
  assert.equal(receipt.outcome, 'already');
  assert.equal(receipt.already, 1);
  assert.equal(receipt.changes, 0);
  assert.equal(receipt.confirmed, 0);
  assert.deepEqual(calls, ['inspect']);
  assert.equal(history.size, 0);
});
test('操作そのものを依頼された場合は既に状態が一致していても実行記録が必要です', async () => {
  const {host, calls, state} = fixture();
  state.set('a', true);
  const approve = host.writer!.approve;
  host.writer!.approve = action => ({...approve(action)!, mode: 'perform'});
  const {receipt} = await run(host);
  assert.equal(receipt.outcome, 'confirmed');
  assert.deepEqual(calls, ['inspect', 'set', 'inspect']);
});
test('外部の予定イベントが目的の状態に変えても本人の実績にしません', async () => {
  const {host, state, history} = fixture();
  const invoke = host.invoke;
  const scheduled = () => state.set('a', true);
  host.invoke = async (action, signal, ticket) => {
    if (!ticket) return invoke(action, signal);
    scheduled();
    history.set(ticket, {ticket, actor: 'scheduler', target: 'a', action, at: performance.now(), committed: true});
    return {ok: true, truncated: false, data: 'accepted'};
  };
  const {receipt, events} = await run(host);
  assert.equal(state.get('a'), true);
  assert.equal(receipt.outcome, 'unattributed');
  assert.equal(receipt.accepted, 1);
  assert.equal(receipt.attributed, 0);
  assert.equal(receipt.confirmed, 0);
  assert.equal(events.length, 3);
  assert.equal(fulfilled(receipt), false);
});
test('照合できない記録で実行を証明しません', async () => {
  for (const patch of [
    undefined,
    {actor: 'other'},
    {ticket: 'other'},
    {target: 'b'},
    {at: -1},
    {at: Infinity},
    {at: performance.now() + 60000},
    {action: op('set', {id: 'b', value: true})},
    {action: read},
    {committed: false}
  ]) {
    const {host, calls} = fixture();
    const lookup = host.writer!.lookup;
    host.writer!.lookup = ticket => patch && {...lookup(ticket)!, ...patch};
    const {receipt} = await run(host);
    assert.equal(receipt.outcome, 'unattributed');
    assert.equal(receipt.confirmed, 0);
    assert.equal(calls.length, 3);
  }
});
test('対象のずれ、省略、誤った状態や返信の欠落を成功扱いせず変更を再送しません', async () => {
  for (const failure of ['before', 'wrong', 'truncated', 'missing', 'ack']) {
    const {host, calls, state} = fixture([next(write), next(write)]);
    const invoke = host.invoke;
    host.invoke = async (...params) => {
      const res = await invoke(...params);
      if (calls.length === 1 && failure === 'before')
        return {ok: true, truncated: false, data: '{"id":"b","value":true}'};
      if (calls.length === 2 && failure === 'wrong') state.set('a', false);
      if (calls.length === 2 && failure === 'ack') throw Error('lost');
      if (calls.length === 3 && failure === 'truncated')
        return {ok: true, truncated: true, data: '{"id":"a","value":true}'};
      if (calls.length === 3 && failure === 'missing') return {ok: false};
      return res;
    };
    const {receipt} = await run(host);
    assert.equal(receipt.outcome, failure === 'wrong' ? 'different' : 'unknown');
    assert.equal(receipt.confirmed, 0);
    assert.equal(receipt.changes, failure === 'before' ? 0 : 1);
  }
});
test('後の操作で先の対象が元に戻った場合は最終照合で検出します', async () => {
  const {host, calls, state} = fixture([next(write), next(op('set', {id: 'b', value: true}))]);
  host.plan = {...plan, changes: 2};
  host.limits.calls = 7;
  const invoke = host.invoke;
  host.invoke = async (...params) => {
    const res = await invoke(...params);
    if (state.get('b')) state.set('a', false);
    return res;
  };
  const {receipt} = await run(host);
  assert.equal(receipt.outcome, 'different');
  assert.equal(receipt.confirmed, 2);
  assert.equal(fulfilled(receipt), false);
  assert.equal(calls.length, 7);
});
test('権限、必要操作、確認枠、判断回数の不足を開始前に検出します', async () => {
  for (const change of [
    (h: LocalProgram) => {
      h.writer = undefined;
    },
    (h: LocalProgram) => {
      h.limits.changes = 0;
    },
    (h: LocalProgram) => {
      h.limits.calls = 2;
    },
    (h: LocalProgram) => {
      h.limits.turns = 1;
    },
    (h: LocalProgram) => {
      h.plan = {...plan, required: ['other']};
    },
    (h: LocalProgram) => {
      h.plan = {...plan, changes: 2};
      h.limits.calls = 6;
    },
    (h: LocalProgram) => {
      h.tools = h.tools.filter(t => t.kind !== 'read');
    },
    (h: LocalProgram) => {
      h.tools = h.tools.filter(t => t.kind !== 'change');
    }
  ]) {
    const {host, calls} = fixture();
    change(host);
    const {receipt} = await run(host);
    assert.equal(receipt.outcome, 'infeasible');
    assert.equal(receipt.turns, 0);
    assert.deepEqual(calls, []);
  }
});
test('説明の取得では必要な読取を満たさず、前提が揃うまで変更しません', async () => {
  const {host, calls} = fixture([next(op('detail')), next(write)]);
  host.plan = {...plan, reads: 1};
  const {receipt} = await run(host);
  assert.equal(receipt.outcome, 'incomplete');
  assert.deepEqual(calls, ['detail']);
});
test('最初の計画を固定し、余分な読取を切り上げて実行と照合の枠を残します', async () => {
  const {host, calls} = fixture([
    {kind: 'next', actions: [read, op('inspect', {id: 'b'})], plan: {...plan, reads: 1}},
    next(write)
  ]);
  host.plan = undefined;
  host.limits = {calls: 4, changes: 1, turns: 3};
  const {receipt} = await run(host);
  assert.equal(receipt.outcome, 'confirmed');
  assert.equal(receipt.limited, 1);
  assert.deepEqual(calls, ['inspect', 'inspect', 'set', 'inspect']);
});
test('状態が変わらない間はキー順や空白だけが異なる読取を繰り返しません', async () => {
  const other = {name: 'inspect', argumentsJson: '{ "type": 3, "id": "a" }'};
  const {host, calls} = fixture([next(op('inspect', {id: 'a', type: 3})), next(other), next(other)]);
  host.plan = {reads: 1, changes: 0, required: ['inspect']};
  const {receipt} = await run(host);
  assert.equal(receipt.outcome, 'stalled');
  assert.equal(receipt.repeated, 2);
  assert.deepEqual(calls, ['inspect']);
});
test('状態変更後は同じ読取を許し、必要操作を別の読取で代用しません', async () => {
  const {host, calls} = fixture([next(read), next(write), next(read)]);
  host.plan = {...plan, reads: 1};
  assert.equal((await run(host)).receipt.reads, 2);
  assert.equal(calls.length, 6);
  const alternative = fixture([next(read)]);
  alternative.host.tools = [...alternative.host.tools, {name: 'other', kind: 'read'}];
  alternative.host.plan = {reads: 1, changes: 0, required: ['other']};
  assert.equal((await run(alternative.host)).receipt.outcome, 'incomplete');
});
test('権限のない操作、変更を含む一括要求、不正引数は一部も実行しません', async () => {
  for (const step of [
    next(read, write),
    next(read, op('other')),
    next(op('set', {id: 'c', value: true})),
    ...[
      '[]',
      'null',
      '{"x":1e999}',
      '{"__proto__":{}}',
      '{"x":{"constructor":1}}',
      '{"a":"' + 'あ'.repeat(3000) + '"}'
    ].map(argumentsJson => next(read, {...read, argumentsJson}))
  ]) {
    const {host, calls} = fixture([step]);
    assert.equal((await run(host)).receipt.outcome, 'denied');
    assert.deepEqual(calls, []);
  }
});
test('権限がない読取用の計画で変更を要求しても開始しません', async () => {
  const {host, calls} = fixture();
  host.plan = {reads: 1, changes: 0, required: []};
  assert.equal((await run(host)).receipt.outcome, 'denied');
  assert.deepEqual(calls, []);
});
test('最初に確定した計画の差替え、過大な上限、早すぎる終了を拒否します', async () => {
  const {host} = fixture([{kind: 'next', plan, actions: [write]}]);
  assert.equal((await run(host)).receipt.outcome, 'invalid');
  host.limits.calls = 17;
  assert.equal((await run(host)).receipt.outcome, 'invalid');
  assert.equal((await run(fixture([ready]).host)).receipt.outcome, 'incomplete');
});
test('読取だけの依頼では観測を報告し、意味上の成功を判定しません', async () => {
  const {host} = fixture([next(read)]);
  host.plan = {reads: 1, changes: 0, required: []};
  const {receipt} = await run(host);
  assert.equal(receipt.outcome, 'observed');
  assert.equal(receipt.confirmed, 0);
});
test('変更前の中止を尊重し、照合中にも停止します', async () => {
  for (const at of [1, 2]) {
    const {host, calls} = fixture();
    const cancel = new AbortController();
    const invoke = host.invoke;
    host.invoke = async (...args) => {
      const res = await invoke(...args);
      if (calls.length === at) cancel.abort();
      return res;
    };
    await assert.rejects(runOperations(host, cancel.signal), {name: 'AbortError'});
    assert.equal(calls.length, at);
  }
});

test('最後の照合後に別の観測があれば、予定イベントで戻った状態を完了としません', async () => {
  for (const initial of [true, false]) {
    const {host, state, calls} = fixture([next(write), next(read)]);
    state.set('a', initial);
    const choose = host.choose;
    host.choose = async (ctx, signal) => {
      if (ctx.turns === 2) state.set('a', false);
      return choose(ctx, signal);
    };
    const {receipt} = await run(host);
    assert.equal(receipt.outcome, 'different');
    assert.equal(receipt.changes, initial ? 0 : 1);
    assert.equal(calls.length, initial ? 3 : 5);
    assert.equal(fulfilled(receipt), false);
  }
});
test('追加観測が最後の再照合枠を消費しないようにします', async () => {
  for (const calls of [3, 4, 5, 6]) {
    const {host} = fixture([next(write), next(read, op('inspect', {id: 'b'}))]);
    host.limits.calls = calls;
    const {receipt} = await run(host);
    assert.equal(receipt.outcome, 'confirmed');
    assert.equal(receipt.calls, calls < 5 ? 3 : calls);
    assert.equal(receipt.limited, calls < 5 ? 2 : 6 - calls);
  }
});

test('途中で切れた結果だけでは前提を満たさず、読取完了にも変更にも進みません', async () => {
  for (const edit of [false, true]) {
    const {host, calls, state} = fixture(edit ? [next(read), next(write)] : [next(read)]);
    host.plan = {reads: 1, changes: edit ? 1 : 0, required: ['inspect']};
    const invoke = host.invoke;
    host.invoke = async (...args) => {
      const result = await invoke(...args);
      return result.ok && calls.length === 1 ? {...result, truncated: true} : result;
    };
    const {receipt} = await run(host);
    assert.equal(receipt.outcome, 'incomplete');
    assert.equal(receipt.reads, 0);
    assert.deepEqual(calls, ['inspect']);
    assert.equal(state.get('a'), false);
  }
});
test('省略された結果の後で対象を絞った読取が成功すれば前提を満たします', async () => {
  const {host, calls} = fixture([next(op('inspect')), next(read), next(write)]);
  host.plan = {...plan, reads: 1, required: ['inspect', 'set']};
  const invoke = host.invoke;
  host.invoke = async (...args) => {
    const result = await invoke(...args);
    return result.ok && calls.length === 1 ? {...result, truncated: true} : result;
  };
  const {receipt} = await run(host);
  assert.equal(receipt.outcome, 'confirmed');
  assert.equal(receipt.reads, 1);
  assert.equal(receipt.calls, 5);
});
test('別の変更で必須操作の残り枠を使い切る提案は実行前に止めます', async () => {
  const {host, calls, state} = fixture([next(write)]);
  host.tools = [...host.tools, {name: 'publish', kind: 'change'}];
  host.plan = {...plan, required: ['publish']};
  const {receipt} = await run(host);
  assert.equal(receipt.outcome, 'incomplete');
  assert.equal(receipt.changes, 0);
  assert.deepEqual(calls, []);
  assert.equal(state.get('a'), false);
});
test('同じ変更を別の対象で繰り返しても、未実施の必須操作の枠は使えません', async () => {
  const {host, state} = fixture([next(write), next(op('set', {id: 'b', value: true}))]);
  host.tools = [...host.tools, {name: 'publish', kind: 'change'}];
  host.plan = {...plan, changes: 2, required: ['set', 'publish']};
  const {receipt} = await run(host);
  assert.equal(receipt.outcome, 'incomplete');
  assert.equal(receipt.changes, 1);
  assert.equal(state.get('b'), false);
});
test('任意の読取に先んじて必須の読取と説明の枠を確保します', async () => {
  const {host, calls} = fixture([next(op('optional'), read, op('detail')), next(write)]);
  host.tools = [...host.tools, {name: 'optional', kind: 'read'}];
  host.plan = {...plan, reads: 1, required: ['inspect', 'detail', 'set']};
  host.limits = {calls: 5, changes: 1, turns: 3};
  const {receipt} = await run(host);
  assert.equal(receipt.outcome, 'confirmed');
  assert.equal(receipt.limited, 1);
  assert.deepEqual(calls, ['inspect', 'detail', 'inspect', 'set', 'inspect']);
});
test('空の確認結果は状態の証拠にせず、変更の前でも後でも停止します', async () => {
  for (const position of [1, 3]) {
    const {host, calls} = fixture();
    const approve = host.writer!.approve,
      invoke = host.invoke;
    host.writer!.approve = action => ({...approve(action)!, mode: 'perform', matches: () => true});
    host.invoke = async (...args) => {
      const result = await invoke(...args);
      return calls.length === position ? {ok: true, data: '  ', truncated: false} : result;
    };
    const {receipt} = await run(host);
    assert.equal(receipt.outcome, 'unknown');
    assert.equal(receipt.changes, position === 1 ? 0 : 1);
    assert.equal(receipt.confirmed, 0);
  }
});

test('後の必須変更に確認手段がなければ最初の変更前に不足を記録します', async () => {
  const {host, calls, state} = fixture([next(write), next(op('publish', {id: 'b', value: true}))]);
  host.plan = {...plan, changes: 2, required: ['set', 'publish']};
  host.tools = [...host.tools, {name: 'publish', kind: 'change'}];
  host.writer!.readbacks = [
    {change: 'set', reads: ['inspect']},
    {change: 'publish', reads: []}
  ];
  const {receipt} = await run(host);
  assert.deepEqual(calls, []);
  assert.equal(state.get('a'), false);
  assert.equal(receipt.outcome, 'infeasible');
  assert.equal(receipt.turns, 0);
  assert.deepEqual(receipt.shortfall, {kind: 'readback'});
});
test('登録済みの確認手段でも対象の変更に許可されていなければ呼び出しません', async () => {
  const {host, calls} = fixture();
  host.tools = [...host.tools, {name: 'different', kind: 'read'}];
  host.writer!.readbacks = [{change: 'set', reads: ['different']}];
  assert.equal((await run(host)).receipt.outcome, 'denied');
  assert.deepEqual(calls, []);
});
test('変更権限・機能と操作枠・判断枠の不足を分け、引数や権限名は返しません', async () => {
  const variants: [(host: LocalProgram) => void, unknown][] = [
    [
      h => {
        h.writer = undefined;
      },
      {kind: 'permission'}
    ],
    [
      h => {
        h.writer!.readbacks = [];
      },
      {kind: 'permission'}
    ],
    [
      h => {
        h.tools = h.tools.filter(t => t.kind !== 'change');
      },
      {kind: 'tool'}
    ],
    [
      h => {
        h.plan = {...plan, required: ['MISSING_INTERNAL']};
      },
      {kind: 'tool'}
    ],
    [
      h => {
        h.limits.changes = 0;
      },
      {kind: 'changes', required: 1, available: 0}
    ],
    [
      h => {
        h.limits.calls = 2;
      },
      {kind: 'calls', required: 3, available: 2}
    ],
    [
      h => {
        h.limits.turns = 1;
      },
      {kind: 'turns', required: 2, available: 1}
    ],
    [
      h => {
        h.plan = {...plan, changes: 2, reads: 3, required: ['detail', 'inspect', 'set']};
        h.limits.calls = 10;
      },
      {kind: 'calls', required: 11, available: 10}
    ]
  ];
  for (const [alter, issue] of variants) {
    const {host, calls} = fixture();
    alter(host);
    const {receipt} = await run(host);
    assert.equal(receipt.outcome, 'infeasible');
    assert.deepEqual(receipt.shortfall, issue);
    assert.doesNotMatch(JSON.stringify(receipt), /MISSING_INTERNAL|inspect|local/);
    assert.deepEqual(calls, []);
  }
});
test('観測で分かった追加の前提を固定し、残りの読取と変更確認の枠を再計算します', async () => {
  const extra = {reads: 1, required: ['second']};
  const {host, calls} = fixture([
    next(read),
    {kind: 'next', extend: extra, actions: [op('second', {id: 'b'})]},
    next(write),
    ready
  ]);
  host.plan = {...plan, reads: 1, required: ['inspect', 'set']};
  host.limits = {calls: 5, changes: 1, turns: 4};
  host.tools = [...host.tools, {name: 'second', kind: 'read'}];
  const choose = host.choose;
  const snapshots: unknown[] = [];
  host.choose = async (ctx, s) => {
    snapshots.push([ctx.minimum, ctx.pendingChanges, ctx.pendingReads, ctx.goal?.reads]);
    if (ctx.goal) ctx.goal.required.length = 0;
    return choose(ctx, s);
  };
  const {receipt} = await run(host);
  assert.equal(receipt.outcome, 'confirmed');
  assert.equal(receipt.requiredReads, 2);
  assert.equal(receipt.revisions, 1);
  assert.deepEqual(calls, ['inspect', 'second', 'inspect', 'set', 'inspect']);
  assert.deepEqual(snapshots, [
    [{calls: 4, turns: 3}, 1, 1, 1],
    [{calls: 3, turns: 2}, 1, 0, 1],
    [{calls: 3, turns: 2}, 1, 0, 2],
    [{calls: 0, turns: 1}, 0, 0, 2]
  ]);
});
test('再計画時に残り枠が足りなければ追加の操作を送りません', async () => {
  for (const scarce of ['calls', 'turns']) {
    const {host, calls} = fixture([
      next(read),
      {kind: 'next', actions: [op('inspect', {id: 'b'})], extend: {reads: 1, required: []}},
      next(write)
    ]);
    host.plan = {...plan, reads: 1};
    host.limits = {calls: scarce === 'calls' ? 4 : 5, turns: scarce === 'calls' ? 4 : 3, changes: 1};
    const {receipt} = await run(host);
    assert.equal(receipt.outcome, 'infeasible');
    assert.deepEqual(
      receipt.shortfall,
      scarce === 'calls' ? {kind: 'calls', required: 4, available: 3} : {kind: 'turns', required: 3, available: 2}
    );
    assert.deepEqual(calls, ['inspect']);
  }
});
test('再計画で変更の追加、条件の削除、同じ前提の使い回しを認めません', async () => {
  for (const extend of [
    {reads: -1, required: []},
    {reads: 1, changes: 1, required: []},
    {reads: 1, required: ['set']},
    {reads: 0, required: []},
    {reads: 0, required: ['inspect']}
  ]) {
    const {host, calls} = fixture([next(read), {kind: 'next', actions: [op('inspect', {id: 'b'})], extend}]);
    host.plan = {reads: 1, required: ['inspect'], changes: 0};
    assert.equal((await run(host)).receipt.outcome, 'invalid');
    assert.deepEqual(calls, ['inspect']);
  }
  const after = fixture([next(write), {kind: 'next', actions: [read], extend: {reads: 1, required: []}}]);
  assert.equal((await run(after.host)).receipt.outcome, 'invalid');
  assert.deepEqual(after.calls, ['inspect', 'set', 'inspect']);
});
test('読取が途中で切れ、同じ計画を続行できない場合は次の判断を消費しません', async () => {
  const {host, calls} = fixture([next(read), next(write)]);
  host.plan = {...plan, reads: 1};
  host.limits = {calls: 4, turns: 3, changes: 1};
  const invoke = host.invoke;
  host.invoke = async (...args) => {
    const res = await invoke(...args);
    return res.ok ? {...res, truncated: true} : res;
  };
  const {receipt} = await run(host);
  assert.equal(receipt.turns, 1);
  assert.equal(receipt.outcome, 'infeasible');
  assert.deepEqual(receipt.shortfall, {kind: 'calls', required: 4, available: 3});
  assert.deepEqual(calls, ['inspect']);
});

test('不正な照合一覧や計画外の変更は実行しません', async () => {
  for (const routes of [
    [{change: 'inspect', reads: ['inspect']}],
    [{change: 'set', reads: ['set']}],
    [{change: 'set', reads: ['missing']}],
    [{change: 'set', reads: ['inspect', 'inspect']}],
    [
      {change: 'set', reads: []},
      {change: 'set', reads: ['inspect']}
    ]
  ]) {
    const {host, calls} = fixture();
    host.writer!.readbacks = routes;
    assert.equal((await run(host)).receipt.outcome, 'invalid');
    assert.deepEqual(calls, []);
  }
  const {host, calls} = fixture([next(op('other', {id: 'a', value: true}))]);
  host.tools = [...host.tools, {name: 'other', kind: 'change'}];
  host.plan = {...plan, changes: 2};
  host.writer!.readbacks = [
    {change: 'set', reads: ['inspect']},
    {change: 'other', reads: ['inspect']}
  ];
  assert.equal((await run(host)).receipt.outcome, 'denied');
  assert.deepEqual(calls, []);
});
test('計画で追加した前提を他の読取で埋めたり、後の判断で外すことはできません', async () => {
  const {host, calls} = fixture([
    next(read),
    {kind: 'next', extend: {reads: 1, required: ['different']}, actions: [op('inspect', {id: 'b'})]},
    next(write)
  ]);
  host.plan = {...plan, reads: 1};
  host.tools = [...host.tools, {name: 'different', kind: 'read'}];
  const {receipt} = await run(host);
  assert.equal(receipt.outcome, 'incomplete');
  assert.equal(receipt.revisions, 1);
  assert.deepEqual(calls, ['inspect', 'inspect']);
});
