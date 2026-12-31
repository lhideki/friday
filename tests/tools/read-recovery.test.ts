import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type ActionQuestion, type LocalActions} from '../../src/agents/local-actions.ts';
import {collectReadings} from '../../src/tools/operations/readings.ts';
import {runOperations} from '../../src/tools/operations/session.ts';

const help = 'key は表示名、id は整数です。';
const find = (id: string | number) => ({name: 'find', argumentsJson: JSON.stringify({id})});
const next = (...actions: ReturnType<typeof find>[]) =>
  JSON.stringify({outcome: 'next', actions, extension: [], focus: [], sources: []});
const stop = JSON.stringify({outcome: 'blocked', actions: [], extension: [], focus: [], sources: []});
const done = (index: number) =>
  JSON.stringify({outcome: 'ready', actions: [], extension: [], focus: [], sources: [index]});
const view = (q: ActionQuestion) => JSON.parse(q.prompt.split('\n').at(-1)!);
function execute(
  steps: ((q: ActionQuestion) => string)[],
  invoke: LocalActions['invoke'],
  extra: Partial<LocalActions> = {}
) {
  const prompts: ActionQuestion[] = [];
  const program = localActions({
    mission: '番号 28 の品目の残数を調べてください。',
    tools: [
      {name: 'find', kind: 'read', signature: 'id', readHelp: help},
      {name: 'doc', kind: 'describe', signature: 'name', readHelp: 'internal-marker'}
    ],
    limits: {calls: 4, changes: 0, turns: 4},
    plan: {reads: 1, changes: 0, required: ['find']},
    selectReadings: 'required',
    select: async q => {
      prompts.push(q);
      return steps[prompts.length - 1]?.(q);
    },
    invoke,
    ...extra
  });
  return {prompts, result: runOperations(program, new AbortController().signal)};
}

test('引数が不適合なら依頼と引数説明に照らして違う読取を選択でき、根拠には成功した原文だけを使います', async () => {
  const calls: string[] = [];
  const {result, prompts} = execute(
    [
      () => next(find('28')),
      q => {
        const [row] = view(q).events;
        return row.failure === 'arguments' && row.readHelp === help && row.argumentsJson === find('28').argumentsJson
          ? next(find(28))
          : stop;
      },
      () => done(2)
    ],
    async call => {
      calls.push(call.argumentsJson);
      if (call.argumentsJson === find(28).argumentsJson) return {ok: true, data: '残り3個', truncated: false};
      return {ok: false, failure: 'arguments'};
    },
    {limits: {calls: 2, changes: 0, turns: 3}}
  );
  const {receipt, events} = await result;
  assert.equal(receipt.outcome, 'observed');
  assert.deepEqual(calls, ['{"id":"28"}', '{"id":28}']);
  assert.deepEqual([receipt.reads, receipt.calls, receipt.turns, receipt.failures], [1, 2, 3, 1]);
  assert.deepEqual(view(prompts[1]).coverage.unavailable, [1]);
  assert.equal(view(prompts[1]).coverage.minimumMet, false);
  assert.equal(view(prompts[2]).events[0].readHelp, undefined);
  assert.equal(view(prompts[2]).events[0].failure, undefined);
  assert.deepEqual(
    collectReadings(events).pages.map(p => p.index),
    [2]
  );
  assert.doesNotMatch(JSON.stringify([receipt, collectReadings(events)]), /arguments|表示名/);
});

test('新たな読取の失敗や続きのない断片に限り、未達の復旧に一度だけ推論量の候補を渡します', async () => {
  for (const failure of ['arguments', 'execution', 'partial'] as const) {
    const {result, prompts} = execute(
      [() => next(find('28')), () => next(find(28)), () => done(2)],
      async request =>
        request.argumentsJson === find(28).argumentsJson
          ? {ok: true, data: '原文', truncated: false}
          : failure === 'partial'
            ? {ok: true, data: '断片', truncated: true}
            : {ok: false, failure},
      {guideReads: 'pending', readRecoveryEffort: 'medium'}
    );
    const {receipt} = await result;
    assert.equal(receipt.outcome, 'observed');
    assert.deepEqual(
      prompts.map(q => q.effort),
      [undefined, 'medium', undefined]
    );
    assert.equal(receipt.calls, 2);
    assert.equal(receipt.turns, 3);
    assert(!prompts.some(q => q.prompt.includes('medium')));
  }
});

test('判別できない失敗、未許可の設定、充足済みの最低数や取得可能な続きで推論量を変更しません', async () => {
  const active = {guideReads: 'pending', readRecoveryEffort: 'medium'} as const;
  const fail = async () => ({ok: false, failure: 'execution'}) as const;
  const examples: Partial<LocalActions>[] = [
    {invoke: async () => ({ok: false})},
    {guideReads: undefined},
    {readRecoveryEffort: undefined},
    {readRecoveryEffort: 'high'},
    {readRecoveryEffort: 'invalid'},
    {selectReadings: undefined},
    {
      invoke: async (_call, _signal, _ticket, snapshot) => ({
        ok: true,
        data: '頭',
        truncated: true,
        page: {snapshot: snapshot!, length: 2}
      }),
      readPage: async () => {
        throw Error('取得を依頼していません');
      }
    }
  ];
  for (const extra of examples) {
    function answer(text: string) {
      if (!Object.hasOwn(extra, 'selectReadings')) return text;
      const body = JSON.parse(text);
      delete body.sources;
      return JSON.stringify(body);
    }
    const {result, prompts} = execute([() => answer(next(find(28))), () => answer(stop)], fail, {...active, ...extra});
    assert.equal((await result).receipt.decision, 'declined', Object.keys(extra).join(','));
    assert.equal(prompts.length, 2);
    if (extra.readPage) assert.equal(view(prompts[1]).coverage.paging.length, 1);
    assert(prompts.every(q => q.effort === undefined));
  }
  const {result, prompts} = execute(
    [() => next(find(28), find('別項目')), () => done(1)],
    async call => (call.argumentsJson === find(28).argumentsJson ? {ok: true, data: '原文', truncated: false} : fail()),
    active
  );
  assert.equal((await result).receipt.outcome, 'observed');
  assert(prompts.every(q => q.effort === undefined));
});

test('実行失敗を対象不存在や根拠と見なさず、同じ要求の再送と無確認の完了を拒みます', async () => {
  const {prompts, result} = execute([() => next(find(28)), () => next(find(28)), () => done(1)], async () => ({
    ok: false,
    failure: 'execution'
  }));
  const {receipt, events} = await result;
  assert.equal(view(prompts[1]).events[0].failure, 'execution');
  assert.equal(view(prompts[1]).events[0].readHelp, help);
  assert.deepEqual([receipt.calls, receipt.repeated, receipt.failures, receipt.reads], [1, 1, 1, 0]);
  assert.equal(receipt.outcome, 'blocked');
  assert.equal(collectReadings(events).pages.length, 0);
});

test('説明の失敗、分類のない応答、想定外の値やエラー本文を次の判断に流しません', async () => {
  for (const response of [
    {ok: false},
    {ok: false, failure: 'internal-marker'},
    {ok: false, failure: 'arguments', raw: 'internal-marker'},
    {ok: false, failure: {code: 'execution', reason: 'internal-marker'}},
    new Error('internal-marker')
  ]) {
    const {result, prompts} = execute(
      [() => next(find(28), {name: 'doc', argumentsJson: '{"name":"find"}'}), () => stop],
      async call => {
        if (call.name === 'doc') return {ok: false, failure: 'execution'};
        if (response instanceof Error) throw response;
        return response as {ok: false};
      }
    );
    const {events, receipt} = await result;
    assert.equal(receipt.failures, 2);
    assert.deepEqual(
      events.map(e => e.result),
      [{ok: false}, {ok: false}]
    );
    assert.doesNotMatch(prompts[1].prompt, /internal-marker|"failure"|"readHelp"/);
  }
});

test('残りの操作枠がなければ復旧操作を作らず、失敗も1回として消費します', async () => {
  const {result, prompts} = execute([() => next(find('28'))], async () => ({ok: false, failure: 'arguments'}), {
    limits: {calls: 1, turns: 3, changes: 0}
  });
  const {receipt} = await result;
  assert.equal(prompts.length, 1);
  assert.deepEqual([receipt.outcome, receipt.calls, receipt.failures, receipt.reads], ['infeasible', 1, 1, 0]);
});

test('失敗の説明で取得済みの原文と引数を押し出さず、表示のバイト上限を守ります', async () => {
  const data = '日"\\'.repeat(1720);
  const {result, prompts} = execute(
    [() => next(find(28), find('28')), () => done(1)],
    async call =>
      call.argumentsJson === find(28).argumentsJson
        ? {ok: true, data, truncated: false}
        : {ok: false, failure: 'arguments'},
    {tools: [{name: 'find', kind: 'read', signature: 'id', readHelp: '項'.repeat(300)}]}
  );
  const {receipt} = await result;
  const {events} = view(prompts[1]);
  assert.equal(events[0].data, data);
  assert.equal(events[0].argumentsJson, find(28).argumentsJson);
  assert.equal(events[1].readHelp, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(events)) <= 12600);
  assert.equal(receipt.outcome, 'observed');
});
