import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions} from '../../src/agents/local-actions.ts';
import type {LocalGrant} from '../../src/runtime/local-operations.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const mission = '番号 34 の備品数を確認して報告してください。';
const title = '確認',
  summary = '番号を照合しました。',
  sections = [{heading: '回答', body: '12個'}];
const replies = {
  T1: {title, summary, points: ['照合'], criteria: ['数量の原文']},
  T2: {sections},
  T3: {points: ['原文を確認します。']},
  T4: {title, summary, sections}
};
async function exercise(
  strategy: 'single' | 'hierarchical',
  enabled: boolean | 'plan-first' | 'compare-reads' | 'compare-late',
  discloseReads = true
) {
  const {provider, chats} = await fakeProvider(undefined, replies);
  const runtime = new Runtime({dir: ':memory:', provider});
  const efforts: (string | undefined)[] = [];
  const attempts: number[] = [];
  const sizes: number[] = [];
  let suggested: string | undefined;
  let priority: string | undefined;
  const compare = enabled === 'plan-first';
  const compareReads = enabled === 'compare-reads' || enabled === 'compare-late';
  const plan = {reads: 1, changes: 0, required: ['amount']};
  const amount = {
    kind: 'read' as const,
    name: 'amount',
    signature: 'key, detail?',
    readHelp: 'key は番号です。detail で項目を絞ります。'
  };
  const pair = [
    {...amount, readGroup: 'items', readPurpose: '備品の数量', readInputs: 'key は備品番号です。'},
    {...amount, name: 'capacity', readGroup: 'items', readPurpose: '棚の容量', readInputs: 'key は棚番号です。'}
  ];
  const grant: LocalGrant = {
    mission,
    discloseReads,
    readRecovery: typeof enabled === 'string' ? enabled : enabled ? 'step' : undefined,
    onIncompleteRead: 'stop',
    open(assignment) {
      suggested = assignment.readRecoveryEffort;
      priority = assignment.prioritizeRead;
      return localActions({
        mission,
        opening: compare ? 'assessed' : undefined,
        plan: compare ? undefined : plan,
        limits: {calls: 3, turns: enabled === 'compare-late' ? 5 : 4, changes: 0},
        ...(enabled === 'compare-late' ? {offerRead: 'feasible'} : {}),
        selectReadings: 'required',
        guideReads: 'pending',
        readRecoveryEffort: suggested,
        prioritizeRead: assignment.prioritizeRead,
        tools: compare ? pair : [amount],
        async select(question) {
          sizes.push(Buffer.byteLength(question.prompt));
          efforts.push(question.effort);
          const i = efforts.length;
          const data = {focus: [], extension: [], sources: [], actions: []};
          if (i === 4) return JSON.stringify({...data, outcome: 'ready', sources: [3]});
          const args = compareReads
            ? {key: 34, detail: ['識別子', '状態', '数量'][i - 1]}
            : i === 1
              ? {key: '34'}
              : i === 2
                ? {key: 34}
                : {key: 34, detail: '数量'};
          return JSON.stringify({
            ...(compare && i === 1 ? {plan} : data),
            outcome: 'next',
            actions: [{name: 'amount', argumentsJson: JSON.stringify(args)}]
          });
        },
        async invoke(request) {
          const args = JSON.parse(request.argumentsJson);
          attempts.push(Number(args.key));
          if (typeof args.key !== 'number') return {ok: false, failure: 'arguments'};
          if (!args.detail) return {ok: true, truncated: true, data: '不足した断片'};
          if (args.detail !== '数量') return {ok: true, truncated: false, data: args.detail + 'を確認しました。'};
          return {ok: true, truncated: false, data: '確定数量は12個です。'};
        }
      });
    }
  };
  try {
    const id = runtime.startLocal(
      {mission, strategy, allowJoins: strategy !== 'single', languageRoles: true, agentTools: true, budget: 1500000},
      grant
    );
    grant.readRecovery = enabled ? undefined : 'step';
    const state = await runtime.wait(id);
    assert.equal(state.reserved, 0);
    assert.deepEqual(attempts, [34, 34, 34]);
    const outcome = state.localOperations?.receipt;
    assert.equal(outcome?.failures, compareReads ? 0 : 1);
    assert.equal(outcome?.calls, 3);
    assert.equal(outcome?.turns, 4);
    assert.doesNotMatch(JSON.stringify(chats), /不足した断片/);
    if (discloseReads) {
      assert.equal(outcome?.outcome, 'observed');
      assert.equal(state.status, 'completed');
      assert(chats.some(c => c.task === 'T2' && c.prompt.includes('確定数量')));
    } else {
      assert.equal(state.status, 'failed');
      assert.equal(outcome?.handoffFailed, true);
    }
    return {suggested, priority, efforts, sizes, receipt: outcome};
  } finally {
    runtime.close();
  }
}

for (const strategy of ['single', 'hierarchical'] as const) {
  test(strategy + ' で既存の判断のうち読取の復旧時だけ一段上の推論量をホストに提案します', async () => {
    const regular = await exercise(strategy, false);
    const recovery = await exercise(strategy, true);
    assert.equal(regular.suggested, undefined);
    assert.deepEqual(regular.efforts, Array(4).fill(undefined));
    assert.equal(recovery.suggested, 'medium');
    assert.equal(recovery.priority, undefined);
    assert.deepEqual(recovery.efforts, [undefined, 'medium', undefined, undefined]);
    assert.deepEqual(regular.sizes, recovery.sizes);
    assert.deepEqual(regular.receipt, recovery.receipt);
  });
  test(strategy + ' で開示を許可した読取同士の照合に限り同じ一段を割り当てます', async () => {
    const allowed = await exercise(strategy, 'compare-reads');
    const hidden = await exercise(strategy, 'compare-reads', false);
    assert.equal(allowed.priority, 'comparison');
    assert.equal(allowed.suggested, 'medium');
    assert.deepEqual(allowed.efforts, [undefined, undefined, 'medium', undefined]);
    assert.deepEqual(hidden.efforts, Array(4).fill(undefined));
    assert.equal(hidden.priority, undefined);
    assert.equal(hidden.suggested, undefined);
  });
  test(strategy + ' で最後の読取照合を優先しても予算や証拠へのアクセスを増やしません', async () => {
    const late = await exercise(strategy, 'compare-late');
    const hidden = await exercise(strategy, 'compare-late', false);
    assert.equal(late.priority, 'late-comparison');
    assert.equal(late.suggested, 'medium');
    assert.deepEqual(late.efforts, [undefined, undefined, undefined, 'medium']);
    assert.equal(late.receipt?.outcome, 'observed');
    assert.equal(hidden.priority, undefined);
    assert.equal(hidden.suggested, undefined);
    assert.deepEqual(hidden.efforts, Array(4).fill(undefined));
  });
  test(strategy + ' で初回優先の提案を受け取るにはホストの指定と開示許可を必要とします', async () => {
    const allowed = await exercise(strategy, 'plan-first');
    const hidden = await exercise(strategy, 'plan-first', false);
    assert.equal(allowed.priority, 'opening');
    assert.equal(allowed.suggested, 'medium');
    assert.deepEqual(allowed.efforts, ['medium', undefined, undefined, undefined]);
    assert.deepEqual(hidden.efforts, Array(4).fill(undefined));
    assert.equal(hidden.priority, undefined);
    assert.equal(hidden.suggested, undefined);
  });
}
test('原稿担当への読取開示が許可されていなければ復旧時の推論量を提案しません', async () => {
  const result = await exercise('single', true, false);
  assert.equal(result.suggested, undefined);
  assert.deepEqual(result.efforts, Array(4).fill(undefined));
});
