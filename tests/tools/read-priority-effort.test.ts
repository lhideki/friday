import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions, type ActionQuestion} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';

const primary = {
  kind: 'read' as const,
  name: 'current',
  signature: 'key:int',
  readPurpose: '残量を確認します。',
  readInputs: 'key は依頼番号です。',
  readHelp: 'key は整数です。',
  readGroup: 'internal-family'
};
const secondary = {...primary, name: 'nearby', readPurpose: '場所を確認します。', readInputs: 'key は棚の番号です。'};
const call = (key: string | number) => ({name: 'current', argumentsJson: JSON.stringify({key})});
const opening = JSON.stringify({
  plan: {reads: 1, changes: 0, required: ['current']},
  outcome: 'next',
  actions: [call('5')]
});
const another = JSON.stringify({outcome: 'next', extension: [], focus: [], sources: [], actions: [call(5)]});
const finish = JSON.stringify({outcome: 'ready', extension: [], focus: [], sources: [2], actions: []});

async function choose(extra: Partial<LocalActions> = {}, first?: 'cut' | 'refuse' | 'syntax') {
  const sent: ActionQuestion[] = [];
  const ids: unknown[] = [];
  const steps = [opening, another, finish];
  const program = localActions({
    mission: '依頼番号5について現在の残量を調べてください。',
    limits: {calls: 3, turns: 4, changes: 0},
    opening: 'assessed',
    tools: [primary, secondary],
    guideReads: 'pending',
    selectReadings: 'required',
    readRecoveryEffort: 'medium',
    prioritizeRead: 'opening',
    async select(q) {
      sent.push(q);
      if (sent.length === 1) {
        if (first === 'cut') return {incomplete: 'max_output_tokens'};
        if (first === 'syntax') return '{';
        if (first === 'refuse') return;
      }
      return steps.shift();
    },
    async invoke(request) {
      const {key} = JSON.parse(request.argumentsJson);
      ids.push(key);
      return key === 5 ? {ok: true, data: '残量は3箱です。', truncated: false} : {ok: false, failure: 'arguments'};
    },
    ...extra
  });
  const {receipt} = await runOperations(program, new AbortController().signal);
  return {receipt, ids, effort: sent.map(q => q.effort), sent: sent.map(({effort, ...round}) => round)};
}

test('同じ引数の意味を区別する初回だけに復旧用の一段を充て、失敗後の再配分を重ねません', async () => {
  for (const tools of [
    [primary, secondary],
    [secondary, primary]
  ]) {
    const current = await choose({tools});
    const prior = await choose({tools, prioritizeRead: undefined});
    assert.deepEqual(prior.effort, [undefined, 'medium', undefined]);
    assert.deepEqual(current.effort, ['medium', undefined, undefined]);
    assert.deepEqual(current.sent, prior.sent);
    assert.deepEqual(current.receipt, prior.receipt);
    assert.equal(current.receipt.outcome, 'observed');
    assert.deepEqual(current.ids, ['5', 5]);
    assert(!JSON.stringify(current.sent).includes(primary.readGroup));
  }
});

test('意味の違いを表示していない場合や用途の異なるグループでは復旧まで一段を残します', async () => {
  const others = [
    {...secondary, signature: 'id:int'},
    {...secondary, readGroup: 'other'},
    {...secondary, readGroup: undefined},
    {...secondary, readInputs: primary.readInputs},
    {...secondary, readInputs: undefined},
    {...secondary, readInputs: '異なる\n値'},
    {...secondary, readPurpose: undefined},
    {...secondary, kind: 'describe' as const},
    {...secondary, kind: 'change' as const}
  ];
  for (const other of others) {
    const flow = await choose({tools: [primary, other]});
    assert.deepEqual(flow.effort, [undefined, 'medium', undefined]);
    assert.equal(flow.receipt.outcome, 'observed');
  }
  const overflow = await choose({
    tools: [
      primary,
      secondary,
      ...Array.from({length: 9}, (_, i) => ({...secondary, name: 'extra' + i, readInputs: 'n'.repeat(500)}))
    ]
  });
  assert.deepEqual(overflow.effort, [undefined, 'medium', undefined]);
  assert(!JSON.parse(overflow.sent[0].prompt.split('\n').at(-1)!).tools.some((r: string[]) => r[4]));
  for (const extra of [
    {guideReads: undefined},
    {selectReadings: undefined},
    {limits: {turns: 1, changes: 0, calls: 3}}
  ]) {
    const one = await choose(extra, 'refuse');
    assert.deepEqual(one.effort, [undefined]);
    assert.deepEqual(one.ids, []);
  }
  const regular = await choose({opening: 'compact'});
  assert.deepEqual(regular.effort, [undefined, 'medium', undefined]);
});

test('初回の形式を訂正するときも追加の推論量や呼出枠を増やしません', async () => {
  for (const kind of ['cut', 'syntax'] as const) {
    const flow = await choose({}, kind);
    assert.deepEqual(flow.effort, ['medium', undefined, undefined, undefined]);
    assert.deepEqual(flow.ids, ['5', 5]);
    assert.equal(flow.receipt.outcome, 'observed');
    assert.equal(flow.receipt.turns, 4);
  }
});
test('推論量を指定できないときや予約が取れないときは代わりの操作に移りません', async () => {
  for (const readRecoveryEffort of [undefined, 'none', 'high']) {
    const flow = await choose({readRecoveryEffort});
    assert.deepEqual(flow.effort, [undefined, undefined, undefined]);
  }
  const stopped = await choose({readRecoveryEffort: 'low'}, 'refuse');
  assert.deepEqual(stopped.effort, ['low']);
  assert.deepEqual(stopped.ids, []);
  assert.equal(stopped.receipt.decision, 'unavailable');
});
