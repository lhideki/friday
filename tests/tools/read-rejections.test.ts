import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import type {Choice, LocalProgram} from '../../src/tools/operations/contract.ts';

const plan = {reads: 2, required: ['find', 'inspect'], changes: 0};
const one = {reads: 1, required: ['find'], changes: 0};
const limits = {turns: 4, calls: 2, changes: 0};
const tools = [
  {name: 'find', kind: 'read', signature: 'id'},
  {name: 'inspect', kind: 'read', signature: 'id'},
  {name: 'replace', kind: 'change', signature: 'id'}
] as const;
const denied = {discarded: 'read-proposal'} as const;
const operation = (name: string, id: number) => ({name, argumentsJson: JSON.stringify({id})});
const read = (name: string, id: number) => ({
  outcome: 'next',
  actions: [operation(name, id)],
  sources: [],
  focus: [],
  extension: []
});
const first = read('find', 1),
  second = read('inspect', 2);
const ready = (...sources: number[]) => ({outcome: 'ready', sources, focus: []});
const decline = {...first, outcome: 'blocked', actions: []};
const conflict = {...read('inspect', 99), sources: [1]};
const missing = {...conflict, extension: [{reads: 1, required: ['inspect']}]};

async function trial(steps: unknown[], options: Partial<LocalActions> = {}, controller = new AbortController()) {
  const calls: string[] = [];
  const prompts: string[] = [];
  const program = localActions({
    mission: '資料と直近の記録を照合してください。',
    plan,
    tools,
    limits,
    selectReadings: 'required',
    guideReads: 'routes',
    offerRead: 'feasible',
    reconsiderRead: 'settled-read',
    async select({prompt}) {
      prompts.push(prompt);
      const step = steps.shift();
      if (step instanceof Error) throw step;
      if (typeof step === 'function') return step();
      if (step === denied || step === undefined || typeof step === 'string') return step;
      return JSON.stringify(step);
    },
    async invoke({name, argumentsJson}) {
      const id = JSON.parse(argumentsJson).id;
      calls.push(name + '-' + id);
      return {ok: true, data: '観測' + id, truncated: id === 10};
    },
    ...options
  });
  const result = await runOperations(program, controller.signal);
  const views = prompts.map(s => JSON.parse(s.split('\n').at(-1)!));
  return {...result, calls, prompts, views};
}

test('実行前に破棄した読取の提案は再送せず、既存の判断枠と必須指定で新しく選び直します', async () => {
  const {receipt: r, views, calls, prompts} = await trial([first, denied, second, ready(1, 2)]);
  assert.deepEqual([r.outcome, r.calls, r.turns, r.readCorrection, r.selectedReads], ['observed', 2, 4, 'proposal', 2]);
  assert.deepEqual(calls, ['find-1', 'inspect-2']);
  assert.deepEqual(
    views.map(v => v.status.readCorrection),
    [undefined, undefined, 'proposal', undefined]
  );
  assert.equal(views[2].remainingDecisions, 2);
  assert.equal(views[2].status.remaining, 1);
  assert.deepEqual(views[2].status.pendingRequired, ['inspect']);
  assert.equal(views[2].coverage.minimumMet, false);
  assert.match(prompts[2], /形式/);
  assert.doesNotMatch(prompts[2], /追加読取に回答用の sources が含まれていました/);
  assert.equal(r.revisions, undefined);
});

test('訂正理由を含むモデル本文や他のマーカー、受信不能、見送り、途中切れでは訂正しません', async () => {
  for (const step of [
    JSON.stringify(denied),
    '{',
    undefined,
    decline,
    () => ({incomplete: 'max_output_tokens'}),
    () => ({...denied, extra: 'untrusted'}),
    () => ({discarded: 'write-proposal'}),
    () => null,
    () => Object.create(denied),
    () => Object.defineProperty({...denied}, 'operation', {value: 'rejected'}),
    () => ({...denied, [Symbol('extra')]: 1}),
    () => ({
      get discarded() {
        throw Error('must not inspect action');
      }
    }),
    () => Object.assign(Object.create({discarded: 'read-proposal'}), {discarded: 'read-proposal', other: true}),
    ready(1),
    read('replace', 9)
  ]) {
    const {receipt: r, calls, views} = await trial([first, step, second, ready(1, 2)]);
    assert.equal(r.readCorrection, undefined);
    assert.deepEqual(calls, ['find-1']);
    assert.equal(views.length, 2);
    assert.notEqual(r.outcome, 'observed');
  }
});

test('許可のない設定、根拠選択なし、初回、最後の判断では訂正しません', async () => {
  for (const override of [
    {reconsiderRead: undefined},
    {reconsiderRead: 'keep-required'},
    {reconsiderRead: 'once'},
    {reconsiderRead: 'followup'},
    {reconsiderRead: 'through-final'},
    {offerRead: undefined},
    {limits: {...limits, turns: 3}}
  ] as const) {
    const {receipt: r, calls, views} = await trial([first, denied, second, ready(1, 2)], override);
    assert.deepEqual([r.readCorrection, calls, views.length], [undefined, ['find-1'], 2]);
  }
  const open = await trial([denied, first, second, ready(1, 2)]);
  assert.deepEqual([open.receipt.readCorrection, open.calls, open.views.length], [undefined, [], 1]);
  const final = await trial([first, denied, second], {limits: {...limits, turns: 2}, plan: one});
  assert.deepEqual([final.receipt.readCorrection, final.calls, final.views.length], [undefined, ['find-1'], 2]);
  const unbound = await trial([JSON.stringify({outcome: 'next', actions: first.actions}), denied, second], {
    selectReadings: undefined
  });
  assert.equal(unbound.receipt.readCorrection, undefined);
  assert.equal(unbound.views.length, 2);
});

test('他の訂正と合計一回に制限し、有効な追加の必須条件を解消したことにしません', async () => {
  for (const [a, b] of [
    [denied, denied],
    [denied, conflict],
    [conflict, denied],
    [missing, denied]
  ]) {
    const {receipt: r, calls} = await trial([first, a, b, second, ready(1, 2)], {
      plan: one,
      limits: {...limits, calls: 4, turns: 6}
    });
    assert.deepEqual([r.turns, r.decision, calls], [3, 'invalid', ['find-1']]);
    assert.equal(r.readCorrection, a === denied ? 'proposal' : 'sources');
    if (a === missing) assert.deepEqual([r.revisions, r.requiredReads], [1, 2]);
  }
});

test('最後に残った訂正は根拠を伴う回答判断のみで、新しい照会や途中結果での完了を拒否します', async () => {
  for (const step of [ready(1), ready(2), second, decline]) {
    const {receipt: r, calls} = await trial([first, denied, step], {plan: one, limits: {...limits, turns: 3}});
    assert.deepEqual([r.readCorrection, r.turns, calls], ['proposal', 3, ['find-1']]);
    assert.equal(r.outcome === 'observed', step.outcome === 'ready' && step.sources[0] === 1);
  }
  const cut = await trial([read('find', 10), denied, ready(1)], {plan: one, limits: {...limits, turns: 3}});
  assert.notEqual(cut.receipt.outcome, 'observed');
  assert.equal(cut.receipt.readCorrection, undefined);
});

test('精算が不明な例外や中断は追加の判断や実行につなげません', async () => {
  const controller = new AbortController();
  let continued = 0;
  const retry = () => {
    continued++;
    return JSON.stringify(second);
  };
  await assert.rejects(trial([first, new Error('unsettled'), retry]), /unsettled/);
  await assert.rejects(
    trial(
      [
        first,
        () => {
          controller.abort();
          return denied;
        },
        retry
      ],
      {},
      controller
    ),
    {name: 'AbortError'}
  );
  assert.equal(continued, 0);
});

test('独自の選択器も未許可、変更、追加計画、未読の提案の訂正を実行に使えません', async () => {
  for (const key of ['old', 'write', 'extension', 'no-read'] as const) {
    let turns = 0;
    const host: LocalProgram = {
      limits: {turns: 6, calls: 8, changes: 1},
      tools: tools.map(({name, kind}) => ({name, kind})),
      plan: key === 'write' ? {reads: 1, changes: 1, required: ['find', 'replace']} : plan,
      writer: {
        principal: 'operator',
        approve() {
          return undefined;
        },
        lookup() {
          return undefined;
        }
      },
      reconsiderRead: key === 'old' ? 'keep-required' : 'settled-read',
      async choose(): Promise<Choice> {
        if (++turns === 1 && key !== 'no-read') return {kind: 'next', actions: first.actions};
        if (turns > 2) return {kind: 'blocked'};
        return {
          kind: 'reconsiderRead',
          reason: 'proposal',
          ...(key === 'extension' ? {extend: {reads: 1, required: []}} : {})
        };
      },
      async invoke() {
        return {ok: true, data: '確認', truncated: false};
      }
    };
    const {receipt: r} = await runOperations(host, new AbortController().signal);
    assert.deepEqual([turns, r.readCorrection, r.revisions], [key === 'no-read' ? 1 : 2, undefined, undefined]);
    assert.notEqual(r.outcome, 'observed');
  }
});

test('複数の残件を判断枠に収められなければ再提案を出しません', async () => {
  const {
    receipt: r,
    calls,
    views
  } = await trial([first, denied, second, ready(1, 2)], {
    plan: {...plan, reads: 5},
    limits: {changes: 0, calls: 5, turns: 4}
  });
  assert.deepEqual([r.turns, calls, views.length, r.readCorrection], [2, ['find-1'], 2, undefined]);
  assert.notEqual(r.outcome, 'observed');
});

test('取得結果の一部や無関係な読取で必須指定を置き換えられません', async () => {
  for (const invalid of [read('find', 2), read('inspect', 10), read('replace', 4), ready(1)]) {
    const {receipt: r, calls} = await trial([first, denied, invalid, ready(1)]);
    assert.notEqual(r.outcome, 'observed');
    assert.equal(r.readCorrection, 'proposal');
    assert.equal(
      calls.some(s => s.startsWith('replace-')),
      false
    );
    assert.ok(calls.length <= 2);
  }
});

test('提案を破棄しても既に採用した追加指定と取得済みの根拠を保持します', async () => {
  const addon = {...read('find', 3), extension: [{reads: 2, required: ['inspect']}]};
  const {
    receipt: r,
    views,
    calls
  } = await trial([first, addon, denied, second, ready(1, 3)], {plan: one, limits: {calls: 3, turns: 5, changes: 0}});
  assert.deepEqual(
    [r.turns, r.calls, r.requiredReads, r.revisions, r.readCorrection, r.outcome],
    [5, 3, 3, 1, 'proposal', 'observed']
  );
  assert.deepEqual(calls, ['find-1', 'find-3', 'inspect-2']);
  assert.deepEqual(views[3].status.pendingRequired, ['inspect']);
  assert.deepEqual(views[3].coverage.seen, [1, 2]);
});
