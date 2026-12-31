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

async function alongsidePage(
  issue: 'arguments' | 'execution' | 'partial' | 'unknown' | 'none',
  extra: Partial<LocalActions> = {},
  reverse = false,
  decline = false
) {
  const sent: unknown[] = [];
  const batch = [find('28'), find(29)];
  if (reverse) batch.reverse();
  const {prompts, result} = execute(
    [() => next(...batch), () => (decline ? stop : next(find(28))), () => done(3)],
    async (call, _, ticket, snapshot) => {
      assert.equal(ticket, undefined);
      const {id} = JSON.parse(call.argumentsJson);
      sent.push(id);
      if (id === 29) return {ok: true, data: '照合', truncated: true, page: {snapshot: snapshot!, length: 4}};
      if (id === 28 || issue === 'none') return {ok: true, data: '残り3個', truncated: false};
      if (issue === 'partial') return {ok: true, data: '断片', truncated: true};
      return issue === 'unknown' ? {ok: false} : {ok: false, failure: issue};
    },
    {
      guideReads: 'pending',
      readRecoveryEffort: 'medium',
      limits: {calls: 6, changes: 0, turns: 5},
      plan: {reads: 2, changes: 0, required: ['find']},
      autoPage: 'packed',
      readPage: async q => {
        assert.deepEqual(q.call, find(29));
        assert.equal(q.from, 2);
        return {...q, data: '完了'};
      },
      ...extra
    }
  );
  const {receipt, events} = await result;
  return {receipt, events, sent, prompts, efforts: prompts.map(q => q.effort)};
}

test('一方の続きを自動で取得しても、同時に失敗した別の読取の復旧に一段を使えます', async () => {
  for (const issue of ['arguments', 'execution', 'partial'] as const)
    for (const autoPage of ['required', 'batch', 'packed'] as const)
      for (const reverse of [false, true]) {
        const current = await alongsidePage(issue, {autoPage}, reverse);
        const original = await alongsidePage(issue, {autoPage, readRecoveryEffort: undefined}, reverse);
        const {receipt: r, sent, prompts, events} = current;
        assert.deepEqual(current.efforts, [undefined, 'medium', undefined]);
        assert.deepEqual(original.efforts, [undefined, undefined, undefined]);
        assert.deepEqual(
          current.prompts.map(q => q.prompt),
          original.prompts.map(q => q.prompt)
        );
        assert.deepEqual(
          [r.outcome, r.turns, r.calls, r.automaticPageTurns, r.pagedReads, r.changes],
          ['observed', 4, 4, 1, 1, 0]
        );
        assert.deepEqual(sent, reverse ? [29, '28', 28] : ['28', 29, 28]);
        const choice = view(prompts[1]);
        assert.equal(choice.status.pendingReads, 1);
        const row = choice.events[reverse ? 1 : 0];
        assert.equal(row.argumentsJson, find('28').argumentsJson);
        assert.equal(row.readHelp, help);
        assert.equal(issue === 'partial' ? row.truncated : row.failure, issue === 'partial' ? true : issue);
        const {pages} = collectReadings(events);
        assert.deepEqual(
          pages.map(p => p.index),
          [reverse ? 1 : 2, 3]
        );
        assert.deepEqual(
          pages.filter(p => p.selection).map(p => p.index),
          [3]
        );
      }
});

test('自動ページの取得自体、分類のない失敗、充足済みや許可のない復旧で推論量を上げません', async () => {
  for (const issue of ['unknown', 'none'] as const) {
    const {receipt, efforts} = await alongsidePage(issue, {plan: {reads: 3, changes: 0, required: []}}, false, true);
    assert.equal(receipt.automaticPageTurns, 1);
    assert.deepEqual(efforts, [undefined, undefined]);
  }
  for (const options of [
    {guideReads: undefined},
    {readRecoveryEffort: undefined},
    {readRecoveryEffort: 'high'},
    {plan: {reads: 1, changes: 0, required: []}}
  ]) {
    const {receipt, efforts} = await alongsidePage('execution', options, false, true);
    assert.equal(receipt.automaticPageTurns, 1);
    assert.deepEqual(efforts, [undefined, undefined]);
  }
});

test('自動取得の後の辞退を上書きせず、失敗した読取や追加ページを再送しません', async () => {
  const {receipt, efforts, sent} = await alongsidePage('arguments', {readRecoveryEffort: 'low'}, false, true);
  assert.deepEqual(efforts, [undefined, 'low']);
  assert.deepEqual(sent, ['28', 29]);
  assert.deepEqual(
    [receipt.decision, receipt.calls, receipt.turns, receipt.pageCalls, receipt.selectedReads],
    ['declined', 3, 3, 1, undefined]
  );
});

test('取得中に観測が変わったページ自体を新たな復旧対象にせず、操作判断で再取得しません', async () => {
  const {receipt, efforts, sent, prompts} = await alongsidePage(
    'none',
    {
      readPage: async q => ({...q, snapshot: 'other', data: '異常'})
    },
    false,
    true
  );
  assert.deepEqual(efforts, [undefined, undefined]);
  assert.deepEqual(sent, ['28', 29]);
  assert.deepEqual(
    [receipt.failures, receipt.pageCalls, receipt.calls, receipt.turns, receipt.decision],
    [1, 1, 3, 3, 'declined']
  );
  assert(!prompts[1].prompt.includes('異常'));
  assert.deepEqual(view(prompts[1]).coverage.complete, [1]);
});

const compareResults = {
  guideReads: 'routes',
  readRecoveryEffort: 'medium',
  prioritizeRead: 'comparison'
} as const;

test('異なる引数の結果が同時に見えた判断に一度だけ推論量を配分し、選択や操作枠は変えません', async () => {
  const run = async (priority: LocalActions['prioritizeRead']) => {
    const {result, prompts} = execute(
      [() => next(find(27)), () => next(find(28)), () => next(find(29)), () => done(2)],
      async call => ({ok: true, data: '記録 ' + JSON.parse(call.argumentsJson).id, truncated: false}),
      {...compareResults, prioritizeRead: priority, plan: {reads: 3, changes: 0, required: ['find']}}
    );
    const {receipt} = await result;
    return {
      receipt,
      choices: prompts.map(({prompt, format}) => ({prompt, format})),
      efforts: prompts.map(q => q.effort)
    };
  };
  const old = await run(undefined);
  const current = await run('comparison');
  assert.deepEqual(old.efforts, Array(4).fill(undefined));
  assert.deepEqual(current.efforts, [undefined, undefined, 'medium', undefined]);
  assert.deepEqual(current.choices, old.choices);
  assert.deepEqual(current.receipt, old.receipt);
  assert.equal(current.receipt.outcome, 'observed');
  assert.deepEqual([current.receipt.calls, current.receipt.turns], [3, 4]);
});

test('完全な取得と断片を見比べて次の調査を選べますが、途中で切れた取得は根拠にできません', async () => {
  for (const source of [1, 2]) {
    const {result, prompts} = execute(
      [() => next(find(28), find(29)), () => done(source)],
      async call => ({ok: true, data: '原文', truncated: call.argumentsJson === find(29).argumentsJson}),
      compareResults
    );
    const {receipt, events} = await result;
    assert.equal(view(prompts[1]).coverage.minimumMet, true);
    assert.equal(prompts[1].comparingReadings, true);
    assert.deepEqual(
      prompts.map(q => q.effort),
      [undefined, 'medium']
    );
    assert.equal(receipt.outcome === 'observed', source === 1);
    assert.deepEqual(
      collectReadings(events).pages.map(p => p.index),
      [1]
    );
  }
});

test('一段上げられる場面が二度あっても最初の復旧または比較だけに使います', async () => {
  for (const firstError of [true, false]) {
    const {result, prompts} = execute(
      [() => next(find(27), find(28)), () => next(find(29), find(30)), () => stop],
      async call => {
        if (call.argumentsJson === find(firstError ? 27 : 29).argumentsJson) return {ok: false, failure: 'execution'};
        return {ok: true, truncated: false, data: '記録'};
      },
      {...compareResults, plan: {reads: 4, changes: 0, required: ['find']}, limits: {calls: 6, turns: 5, changes: 0}}
    );
    const {receipt} = await result;
    assert.equal(receipt.outcome, 'blocked');
    assert.equal(receipt.decision, 'declined');
    assert.deepEqual(
      prompts.map(q => q.effort),
      [undefined, 'medium', undefined]
    );
    assert.deepEqual(
      prompts.map(q => q.comparingReadings),
      [undefined, firstError ? undefined : true, undefined]
    );
    assert.equal(receipt.calls, 4);
  }
});

test('推論量の指定、読取の開示、表示中の根拠、操作や判断の余裕がない場合は比較の配分をしません', async () => {
  const reply = (data: string) => async (call: Parameters<LocalActions['invoke']>[0]) => ({
    ok: true as const,
    data: call.argumentsJson === find(28).argumentsJson ? '記録' : data,
    truncated: false
  });
  for (const other of [
    {readRecoveryEffort: undefined},
    {readRecoveryEffort: 'high'},
    {guideReads: undefined},
    {selectReadings: undefined},
    {limits: {calls: 2, turns: 4, changes: 0}},
    {limits: {calls: 4, turns: 2, changes: 0}},
    {invoke: reply(' [ ] ')},
    {guideReads: 'pending', invoke: reply(' [ ] ')},
    {invoke: reply('  ')},
    {invoke: reply('')},
    {invoke: async () => ({ok: false as const})}
  ] satisfies Partial<LocalActions>[]) {
    const first = next(find(28), find(29));
    const output = (value: string) => {
      if (!('selectReadings' in other)) return value;
      const decision = JSON.parse(value);
      delete decision.sources;
      return JSON.stringify(decision);
    };
    const {result, prompts} = execute([() => output(first), () => output(stop)], reply('記録'), {
      ...compareResults,
      ...other
    });
    await result;
    assert.equal(prompts.length, 2);
    assert.deepEqual(
      prompts.map(q => q.effort),
      [undefined, undefined]
    );
  }
});
