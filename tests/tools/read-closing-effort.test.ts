import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type ActionQuestion, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';

const data = (key: number) =>
  JSON.stringify({
    outcome: 'next',
    extension: [],
    focus: [],
    sources: [],
    actions: [{name: 'record', argumentsJson: JSON.stringify({key})}]
  });
const submit = (sources: number[]) =>
  JSON.stringify({outcome: 'ready', extension: [], focus: [], sources, actions: []});
const decline = JSON.stringify({outcome: 'blocked', extension: [], focus: [], sources: [], actions: []});
const tool = {kind: 'read' as const, name: 'record', signature: 'key:int', readHelp: 'key は整数の番号です。'};

async function run(choices: string[], config: Partial<LocalActions> = {}, failing?: 'failed' | 'partial' | 'empty') {
  const sent: ActionQuestion[] = [],
    dispatched: number[] = [];
  const {receipt} = await runOperations(
    localActions({
      mission: '各記録を照合して数量の合計を報告してください。',
      plan: {reads: 2, changes: 0, required: []},
      limits: {calls: 6, turns: 5, changes: 0},
      selectReadings: 'required',
      offerRead: 'feasible',
      guideReads: 'pending',
      readRecoveryEffort: 'medium',
      prioritizeRead: 'late-comparison',
      tools: [tool],
      async select(question) {
        sent.push(question);
        return choices[sent.length - 1];
      },
      async invoke(call) {
        const {key} = JSON.parse(call.argumentsJson);
        dispatched.push(key);
        if (key === 1) {
          if (failing === 'failed') return {ok: false, failure: 'execution'};
          if (failing === 'partial') return {ok: true, truncated: true, data: '途中の記録です。'};
          if (failing === 'empty') return {ok: true, truncated: false, data: '[]'};
        }
        return {ok: true, truncated: false, data: '数量は' + (key + 4) + 'です。'};
      },
      ...config
    }),
    new AbortController().signal
  );
  return {
    effort: sent.map(x => x.effort),
    comparison: sent.map(x => !!x.comparingReadings),
    common: {receipt, dispatched, requests: sent.map(({prompt, format}) => ({prompt, format}))}
  };
}
const list = [data(1), data(2), data(3), data(4), submit([1, 2, 3, 4])];

test('同じ判断と原文で早い照合の一段を残り2判断に移し、最後の判断で重ねません', async () => {
  const before = await run(list, {prioritizeRead: 'comparison'});
  const late = await run(list);
  assert.deepEqual(before.effort, [undefined, undefined, 'medium', undefined, undefined]);
  assert.deepEqual(late.effort, [undefined, undefined, undefined, 'medium', undefined]);
  assert.deepEqual(late.comparison, [false, false, false, true, false]);
  assert.deepEqual(late.common, before.common);
  assert.equal(late.common.receipt.outcome, 'observed');
  assert.deepEqual(late.common.dispatched, [1, 2, 3, 4]);
});

test('操作枠が先に尽きた場合も読取の照合以外に判断を足しません', async () => {
  const steps = [data(1), data(2), submit([1, 2])];
  const cmp = await run(steps, {limits: {calls: 2, turns: 7, changes: 0}});
  assert.deepEqual(cmp.effort, [undefined, undefined, 'medium']);
  assert.deepEqual(cmp.comparison, [false, false, true]);
  assert.equal(cmp.common.receipt.outcome, 'observed');
  assert.equal(cmp.common.receipt.turns, 3);
});

test('必須の読取が最後まで残る場合は達成前に照合用の推論量を使いません', async () => {
  const cmp = await run(list, {plan: {reads: 4, changes: 0, required: []}});
  assert.deepEqual(cmp.effort, [undefined, undefined, undefined, undefined, 'medium']);
  assert.equal(cmp.common.receipt.outcome, 'observed');
  const missing = await run([data(1), data(2), decline], {
    plan: {reads: 2, changes: 0, required: ['other']},
    tools: [tool, {...tool, name: 'other'}],
    limits: {calls: 3, turns: 4, changes: 0}
  });
  assert(!missing.comparison.some(Boolean));
  assert.equal(missing.common.receipt.outcome, 'blocked');
});

test('必須取得の新しい失敗には従来通り先に一段を使い、回答時までに繰り返しません', async () => {
  for (const kind of ['failed', 'partial'] as const) {
    const r = await run([data(1), data(2), data(3), submit([2, 3])], {}, kind);
    assert.deepEqual(r.effort, [undefined, 'medium', undefined, undefined]);
    assert(!r.comparison.some(Boolean));
    assert.equal(r.common.receipt.outcome, 'observed');
  }
});

test('照合できない場合やホストの明示指定が揃わない場合は上げません', async () => {
  const choices = [data(1), data(2), submit([2])];
  const limits = {calls: 2, turns: 3, changes: 0};
  const noStep = await run(choices, {limits}, 'empty');
  assert(!noStep.effort.some(Boolean));
  for (const config of [
    {readRecoveryEffort: 'high'},
    {readRecoveryEffort: undefined},
    {offerRead: undefined},
    {guideReads: undefined},
    {prioritizeRead: undefined}
  ] as const) {
    const x = await run(choices, {limits, ...config});
    assert(!x.comparison.some(Boolean));
    assert(!x.effort.some(Boolean));
  }
  const single = await run([data(1), submit([1])], {
    plan: {reads: 1, changes: 0, required: []},
    limits: {calls: 1, turns: 2, changes: 0}
  });
  assert(!single.effort.some(Boolean));
  assert.equal(single.common.receipt.outcome, 'observed');
});

test('追加照合でも誤った根拠や見送りを成功に変換しません', async () => {
  for (const last of [submit([3]), decline, data(3)]) {
    const x = await run([data(1), data(2), last], {limits: {calls: 2, turns: 3, changes: 0}});
    assert.deepEqual(x.effort, [undefined, undefined, 'medium']);
    assert.notEqual(x.common.receipt.outcome, 'observed');
    assert.deepEqual(x.common.dispatched, [1, 2]);
    assert.equal(x.common.receipt.turns, 3);
  }
});

test('予備の一段は照合機会のない早期の終了に前借りしません', async () => {
  const x = await run([data(1), data(2), submit([1, 2])]);
  assert(!x.effort.some(Boolean));
  assert.equal(x.common.receipt.outcome, 'observed');
});

test('通常の終了を選べる時だけ判定し、部分取得の原文は採用しません', async () => {
  const p = {reads: 1, changes: 0, required: []};
  for (const final of [submit([2]), submit([1])]) {
    const x = await run(
      [data(2), data(1), final],
      {plan: p, limits: {turns: 3, calls: 2, changes: 0}, readRecoveryEffort: 'low', guideReads: 'routes'},
      'partial'
    );
    assert.deepEqual(x.effort, [undefined, undefined, 'low']);
    assert.equal(x.common.receipt.outcome === 'observed', final === submit([1]));
  }
});

test('機能の変更を含む計画には回答前の引上げを使いません', async () => {
  const options: Partial<LocalActions> = {
    plan: {reads: 2, changes: 1, required: ['edit']},
    limits: {calls: 6, turns: 4, changes: 1},
    tools: [tool, {kind: 'change', name: 'edit', signature: 'key:int'}],
    writer: {principal: 'local', approve: () => assert.fail('変更は申請していません'), lookup: () => undefined}
  };
  const sequence = [1, 2].map(key =>
    JSON.stringify({
      outcome: 'next',
      extension: [],
      focus: [],
      inspection: [],
      actions: [{name: 'record', argumentsJson: JSON.stringify({key})}]
    })
  );
  const x = await run(sequence, options);
  assert.deepEqual(x.common.dispatched, [1, 2]);
  assert(!x.effort.some(Boolean));
  assert.equal(x.common.receipt.changes, 0);
});

test('上限までの同じ観測と選択肢に対し引上げは最大1回で、必要な根拠を飛ばしません', async () => {
  const requests = Array.from({length: 7}, (_, k) => data(k + 1));
  for (let n = 3; n <= 8; n++) {
    for (let limit = 2; limit <= 8; limit++) {
      const calls = Math.min(limit, n - 1);
      const seq = [...requests.slice(0, calls), submit([1, calls])];
      const config = {limits: {turns: n, calls: limit, changes: 0}};
      const late = await run(seq, config);
      const prior = await run(seq, {...config, prioritizeRead: 'comparison'});
      assert.deepEqual(late.common, prior.common);
      assert.equal(late.common.receipt.outcome, 'observed');
      assert.equal(late.effort.filter(Boolean).length, 1);
      assert.equal(late.effort.indexOf('medium') + 1, Math.max(3, Math.min(n - 1, calls + 1)));
      assert.equal(late.common.receipt.calls, calls);
      assert.equal(late.common.receipt.turns, calls + 1);
    }
  }
});
