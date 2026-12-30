import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions} from '../../src/agents/local-actions.ts';
import type {LocalProgram, OperationProof, Writer} from '../../src/tools/operations/contract.ts';
import {runOperations} from '../../src/tools/operations/session.ts';

const view = {name: 'inspect', argumentsJson: '{"batch":1,"full":true}'};
const edit = (id: number) => ({name: 'enable', argumentsJson: JSON.stringify({id, value: true})});
const args = (s: string) => JSON.parse(s).id as number;

function example(count: number, mode: Writer['preflight'] = 'shared') {
  const values = Array<boolean>(count).fill(false);
  const journal = new Map<string, OperationProof>();
  const log: string[] = [];
  const decisions: number[] = [];
  let turn = 0;
  const writer: Writer = {
    principal: 'local',
    preflight: mode,
    readbacks: [{change: 'enable', reads: [view.name]}],
    approve(action, phase) {
      const id = args(action.argumentsJson);
      log.push(phase + ':' + id);
      return {
        target: 'private-' + id,
        mode: 'perform',
        read: id % 2 ? {...view, argumentsJson: '{ "full": true, "batch": 1 }'} : {...view},
        matches: data => {
          const state: unknown = JSON.parse(data)[id];
          return typeof state === 'boolean' ? state : undefined;
        }
      };
    },
    lookup: ticket => journal.get(ticket)
  };
  const host: LocalProgram = {
    writer,
    plan: {changes: count, reads: 0, required: ['enable']},
    limits: {turns: 8, calls: 16, changes: 6},
    tools: [
      {name: 'enable', kind: 'change'},
      {name: view.name, kind: 'read'}
    ],
    choose: async context => {
      decisions.push(context.minimum!.calls);
      return turn === count ? {kind: 'ready'} : {kind: 'next', actions: [edit(turn++)]};
    },
    invoke: async (action, _, ticket) => {
      if (!ticket) {
        log.push('read');
        assert.deepEqual(action, view);
        return {ok: true, truncated: false, data: JSON.stringify(values)};
      }
      const id = args(action.argumentsJson);
      values[id] = true;
      log.push('write:' + id);
      journal.set(ticket, {
        ticket,
        target: 'private-' + id,
        action,
        at: performance.now(),
        committed: true,
        actor: writer.principal
      });
      return {ok: true, truncated: false, data: 'ok'};
    }
  };
  const run = () => runOperations(host, new AbortController().signal);
  return {host, writer, values, journal, decisions, log, run};
}

test('個々の変更に新しい前後確認と実行証跡を要求し、同一の全体読取で最後に全件を再照合します', async () => {
  for (const mode of ['all', 'shared'] as const) {
    const {log, decisions, values, journal, run} = example(5, mode);
    const {receipt: r, events} = await run();
    if (mode === 'all') {
      assert.deepEqual(r.shortfall, {kind: 'calls', required: 19, available: 16});
      assert.equal(log.length, 0);
      continue;
    }
    assert.equal(r.outcome, 'confirmed');
    assert.deepEqual([r.calls, r.turns, r.attributed, r.confirmed, r.preparationReads, r.reads], [16, 6, 5, 5, 0, 0]);
    assert.deepEqual(decisions, [16, 16, 16, 16, 16, 1]);
    assert.equal(journal.size, 5);
    assert.ok(values.every(Boolean));
    const ids = values.map((_, i) => i);
    assert.deepEqual(log, [
      ...ids.map(i => 'prepare:' + i),
      ...ids.flatMap(i => ['execute:' + i, 'read', 'write:' + i, 'read']),
      'read'
    ]);
    assert.equal(events.length, 16);
    assert.doesNotMatch(JSON.stringify(r), /private|enable|batch/);
  }
});

test('共通の確認手段があっても、必要な個別検査、変更数、最後の照合の枠を減らしません', async () => {
  for (const count of [3, 5, 6]) {
    const {host, log, run} = example(count);
    host.limits.calls = Math.min(16, count * 3);
    const {receipt: r} = await run();
    assert.equal(r.outcome, 'infeasible');
    assert.equal(r.shortfall?.kind, 'calls');
    assert.equal(r.shortfall.required, count * 3 + 1);
    assert.equal(r.demand?.rechecks, 1);
    assert.equal(r.demand?.stateChecks, count * 2);
    assert.equal(log.length, 0);
  }
});

test('確認の引数違い、重複する対象、後続の判定不能、部分読取では一件も変更しません', async () => {
  for (const issue of ['arguments', 'target', 'absent', 'partial', 'denied']) {
    const {host, writer, values, run, journal} = example(3);
    const approve = writer.approve;
    writer.approve = (call, phase) => {
      const rule = approve(call, phase)!;
      if (args(call.argumentsJson) === 2) {
        if (issue === 'arguments') rule.read = {...view, argumentsJson: '{"batch":2,"full":true}'};
        if (issue === 'target') rule.target = 'private-1';
        if (issue === 'denied') return;
      }
      return rule;
    };
    if (issue === 'absent') values.pop();
    if (issue === 'partial') host.invoke = async () => ({ok: true, truncated: true, data: JSON.stringify(values)});
    const {receipt} = await run();
    assert.equal(receipt.changes, 0);
    assert.equal(journal.size, 0);
    assert.equal(receipt.outcome, ['absent', 'partial'].includes(issue) ? 'unknown' : 'denied');
    assert.ok(receipt.calls <= 1);
  }
});

test('最終判断中の外部変更、別の実行者、途中での許可撤回を検出し、実行を繰り返しません', async () => {
  for (const issue of ['external', 'actor', 'permission', 'missing', 'prior']) {
    const {host, writer, values, run, journal} = example(3);
    const approve = writer.approve,
      choose = host.choose;
    const invoke = host.invoke;
    if (issue === 'permission')
      writer.approve = (call, phase) =>
        phase === 'execute' && args(call.argumentsJson) === 1 ? undefined : approve(call, phase);
    if (issue === 'actor') writer.lookup = ticket => ({...journal.get(ticket)!, actor: 'other'});
    if (issue === 'prior')
      host.invoke = async (op, s, t) => {
        const reply = await invoke(op, s, t);
        if (t && args(op.argumentsJson) === 1) values[0] = false;
        return reply;
      };
    host.choose = async (ctx, s) => {
      const step = await choose(ctx, s);
      if (step.kind === 'ready') {
        if (issue === 'external') values[2] = false;
        if (issue === 'missing') values.pop();
      }
      return step;
    };
    const {receipt} = await run();
    assert.equal(receipt.changes, journal.size);
    if (issue === 'actor' || issue === 'permission') {
      assert.equal(receipt.changes, 1);
      assert.equal(receipt.outcome, issue === 'actor' ? 'unattributed' : 'denied');
    } else {
      assert.equal(receipt.changes, issue === 'prior' ? 2 : 3);
      assert.equal(receipt.outcome, issue === 'missing' ? 'unknown' : 'different');
    }
  }
});

test('同じ初期状態でも、冪等な依頼と実行自体を求める依頼を分けます', async () => {
  const {writer, values, run, journal} = example(3);
  values.fill(true);
  const approve = writer.approve;
  writer.approve = (call, phase) => ({
    ...approve(call, phase)!,
    mode: args(call.argumentsJson) === 1 ? 'perform' : 'ensure'
  });
  const {receipt: r} = await run();
  assert.equal(r.outcome, 'confirmed');
  assert.deepEqual([r.already, r.changes, r.confirmed, r.attributed, journal.size, r.calls], [2, 1, 1, 1, 1, 6]);
});

test('短い初回計画に確認費用を示し、共通の検査経路を用意できないときは操作前に止めます', async () => {
  for (const disjoint of [false, true]) {
    const {host, writer, values, log} = example(5);
    let turn = 0;
    const tools = [...host.tools, {name: 'other', kind: 'change' as const}, {name: 'different', kind: 'read' as const}];
    const program = localActions({
      mission: '個別の項目を検査し、指定した対象を有効にしてください。',
      limits: host.limits,
      opening: 'compact',
      tools: tools.map(t => ({...t, signature: 'id'})),
      writer: {
        ...writer,
        readbacks: [...writer.readbacks!, {change: 'other', reads: ['different']}],
        approve: (action, proposal, phase) => proposal && writer.approve(action, phase)
      },
      invoke: host.invoke,
      select: async ({prompt}) => {
        const question = JSON.parse(prompt.split('\n').at(-1)!);
        if (!turn++) {
          assert.equal(question.capacity[5].protectedCalls, 16);
          assert.equal(question.capacity[5].extraChecks, 0);
          return JSON.stringify({
            outcome: 'plan',
            actions: [],
            plan: {reads: 0, changes: 5, required: disjoint ? ['enable', 'other'] : ['enable']}
          });
        }
        const id = turn - 2;
        return JSON.stringify(
          id < 5
            ? {
                outcome: 'next',
                actions: [edit(id)],
                inspection: [
                  {mode: 'perform', read: view, targetJson: JSON.stringify({id}), expectedJson: '{"value":true}'}
                ]
              }
            : {outcome: 'ready', actions: [], inspection: []}
        );
      }
    });
    const {receipt: r} = await runOperations(program, new AbortController().signal);
    if (disjoint) {
      assert.equal(r.shortfall?.kind, 'readback');
      assert.equal(log.length, 0);
    } else {
      assert.equal(r.outcome, 'confirmed');
      assert.deepEqual([r.prepared, r.calls, r.turns], [5, 16, 7]);
      assert.ok(values.every(Boolean));
    }
  }
});
