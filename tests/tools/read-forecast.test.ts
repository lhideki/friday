import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions, type ActionQuestion} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';

const read = (name: string, n = 1) => ({name, argumentsJson: JSON.stringify({n})});
const plan = {reads: 1, changes: 0, fixedLookups: ['inspect'], changeTools: []};
const estimate = {extraReads: 3, possibleReads: ['other', 'compare']};
const none = {extraReads: 0, possibleReads: []};
const open = {plan, estimate, outcome: 'next', actions: [read('inspect')]};
const next = (name: string, n = 1) => ({
  outcome: 'next',
  actions: [read(name, n)],
  sources: [],
  focus: [],
  extension: []
});
const ready = (...sources: number[]) => ({...next(''), outcome: 'ready', actions: [], sources});
const view = (q: ActionQuestion) => JSON.parse(q.prompt.split('\n').at(-1)!);
const allows = (q: ActionQuestion) => q.format.json_schema.schema.required.includes('estimate');
const closeAllowed = (q: ActionQuestion) =>
  JSON.stringify(q.format.json_schema.schema.properties.outcome).includes('"ready"');

async function play(decisions: unknown[], overrides: Partial<LocalActions> = {}) {
  const questions: ActionQuestion[] = [],
    sent: string[] = [];
  const job = localActions({
    mission: '記録の符号を調べてください。',
    opening: 'routed',
    selectReadings: 'required',
    offerRead: 'feasible',
    readForecast: 'separate',
    guideReads: 'routes',
    limits: {calls: 5, turns: 5, changes: 0},
    tools: [
      {name: 'inspect', kind: 'read', signature: 'n:integer'},
      {name: 'other', kind: 'read', signature: 'n:integer'},
      {name: 'compare', kind: 'read', signature: 'n:integer'},
      {name: 'details', kind: 'describe', signature: 'n:integer'},
      {name: 'update', kind: 'change', signature: 'n:integer'}
    ],
    async select(q) {
      questions.push(q);
      const response = decisions.shift();
      return typeof response === 'string' ? response : JSON.stringify(response);
    },
    async invoke(action, _signal, ticket) {
      assert(!ticket);
      const {n} = JSON.parse(action.argumentsJson);
      sent.push(action.name + '-' + n);
      if (n === 4) return {ok: false, failure: 'execution'};
      return {ok: true, truncated: n === 3, data: n === 2 ? ' ' : '原文の符号' + n};
    },
    ...overrides
  });
  const result = await runOperations(job, new AbortController().signal);
  return {...result, questions, sent, views: questions.map(view)};
}

test('調査の見込みを使い切る前に、確定した必須条件と原文を確認して回答できます', async () => {
  const {
    receipt: r,
    events,
    questions,
    sent,
    views
  } = await play([open, ready(1)], {limits: {turns: 2, calls: 1, changes: 0}});
  assert.deepEqual([r.outcome, r.requiredReads, r.reads, r.turns, r.selectedReads], ['observed', 1, 1, 2, 1]);
  assert.deepEqual(sent, ['inspect-1']);
  assert.deepEqual(questions.map(allows), [true, false]);
  assert(questions[0].prompt.includes('extraReads'));
  assert.equal(views[0].workEstimate, undefined);
  assert.deepEqual(views[1].workEstimate, {totalReads: 4, outstandingLookups: 2});
  assert.deepEqual(views[1].plan, {reads: 1, changes: 0, required: ['inspect']});
  assert(views[1].coverage.minimumMet && closeAllowed(questions[1]));
  assert.equal(views[1].status.remaining, 0);
  assert(!JSON.stringify({r, events}).includes('possibleReads'));
  assert.deepEqual(events[0].selection, [{start: 0, end: Array.from('原文の符号1').length}]);
});
test('同じ実行で件数か手段が必須なら未取得のまま出典を指定しても完了できません', async () => {
  for (const firm of [
    {...plan, reads: 2},
    {...plan, fixedLookups: ['other']},
    {...plan, fixedLookups: ['inspect', 'details']}
  ]) {
    const {
      receipt: r,
      questions,
      sent
    } = await play([{...open, plan: firm, estimate: {...estimate, possibleReads: ['compare']}}, ready(1)]);
    assert.deepEqual(sent, ['inspect-1']);
    assert.equal(r.requiredReads, firm.reads);
    assert(!closeAllowed(questions[1]));
    assert.notEqual(r.outcome, 'observed');
    assert.equal(r.selectedReads, undefined);
  }
});
test('同じ読取と出典で、想定件数と想定先を必須条件として受理した場合だけ残りが必要です', async () => {
  const required = {...plan, reads: 2, fixedLookups: ['inspect', 'other']};
  const forecast = {extraReads: 3, possibleReads: ['compare']};
  const committed = {...required, reads: 5, fixedLookups: [...required.fixedLookups, 'compare']};
  const pair = [];
  for (const fixed of [true, false]) {
    const entry = fixed ? {...open, plan: committed, estimate: none} : {...open, plan: required, estimate: forecast};
    const {receipt: r, sent, questions, views} = await play([entry, next('other'), ready(1, 2)]);
    assert.deepEqual(sent, ['inspect-1', 'other-1']);
    assert.equal(r.reads, 2);
    assert.equal(r.requiredReads, fixed ? 5 : 2);
    assert.equal(views[2].workEstimate.totalReads, 5);
    assert.equal(views[2].status.pendingReads, fixed ? 3 : 0);
    assert.deepEqual(views[2].status.pendingRequired, fixed ? ['compare'] : []);
    assert.equal(closeAllowed(questions[2]), !fixed);
    assert.equal(r.outcome === 'observed', !fixed);
    assert.equal(r.selectedReads, fixed ? undefined : 2);
    pair.push(views[2].events);
  }
  assert.deepEqual(pair[0], pair[1]);
});
test('想定外の機能を使えても、失敗や途中切れを残した必須の取得の代わりにはなりません', async () => {
  for (const n of [2, 3, 4]) {
    const entry = {
      ...open,
      plan: {...plan, reads: 2, fixedLookups: ['inspect', 'other']},
      estimate: {extraReads: 1, possibleReads: []}
    };
    const {receipt: r, sent, views, questions} = await play([entry, next('other', n), next('compare'), ready(1, 3)]);
    assert.deepEqual(sent, ['inspect-1', 'other-' + n, 'compare-1']);
    assert.deepEqual(views[3].status.pendingRequired, ['other']);
    assert.equal(views[3].workEstimate.totalReads, 3);
    assert.equal(r.reads, 2);
    assert(!closeAllowed(questions[3]));
    assert.notEqual(r.outcome, 'observed');
    assert.equal(r.selectedReads, undefined);
  }
});
test('完全な読取を終えた想定先だけを一度引き、失敗や空、途中切れを数えません', async () => {
  for (const n of [1, 2, 3, 4]) {
    const {receipt: r, views} = await play([open, next('other', n), next('other', 5), ready(1)]);
    assert.equal(r.outcome, 'observed');
    assert.deepEqual(
      views.slice(1).map(v => v.workEstimate.outstandingLookups),
      [2, n === 1 ? 1 : 2, 1]
    );
    assert(views.slice(1).every(v => v.workEstimate.totalReads === 4 && v.status.pendingReads === 0));
    assert.equal(r.requiredReads, 1);
  }
});
test('初回の見込みより後で増えた必須の取得を優先し、見込みを理由に取り消しません', async () => {
  const extend = {...next('inspect', 5), extension: [{reads: 1, required: ['other']}]};
  for (const commit of [true, false]) {
    const {receipt: r, questions, views} = await play([open, extend, ...(commit ? [next('other')] : []), ready(1)]);
    assert.deepEqual([r.requiredReads, r.revisions], [2, 1]);
    assert.deepEqual(views[2].status.pendingRequired, ['other']);
    assert.deepEqual(views[2].plan, {reads: 2, changes: 0, required: ['inspect', 'other']});
    assert(!closeAllowed(questions[2]));
    assert.equal(r.outcome === 'observed', commit);
  }
});
test('誤った見込みを変換せず宣言全体を拒否し、初回の操作を実行しません', async () => {
  for (const replacement of [
    undefined,
    null,
    {...estimate, extraReads: 16},
    {...none, extraReads: -1},
    {...none, extraReads: 1.2},
    {...none, force: true},
    ...[['inspect'], ['other', 'other'], ['unknown'], ['update'], ['details']].map(possibleReads => ({
      ...estimate,
      possibleReads
    })),
    {extraReads: 0, possibleReads: ['other']}
  ]) {
    const {sent, receipt: r} = await play([{...open, estimate: replacement}]);
    assert.deepEqual([r.decision, r.calls, r.turns, sent], ['invalid', 0, 1, []]);
  }
  for (const first of [
    {...open, plan: {...plan, reads: 0, fixedLookups: []}},
    {...open, plan: {...plan, reads: 1, fixedLookups: ['inspect', 'compare']}, estimate: none},
    {...open, plan: {...plan, changes: 1, changeTools: ['update']}},
    {...open, outcome: 'blocked_input', actions: []},
    {...open, actions: [read('unregistered')]}
  ]) {
    const {sent, receipt: r} = await play([first]);
    assert.deepEqual([r.decision, r.calls, sent], ['invalid', 0, []]);
  }
});
test('見込みは調査開始時だけ宣言でき、以降の判断に混ざれば送出しません', async () => {
  const {sent, receipt: r, questions} = await play([open, {...next('compare'), estimate: none}]);
  assert.deepEqual([sent, r.decision], [['inspect-1'], 'invalid']);
  assert.deepEqual(questions.map(allows), [true, false]);
});
test('確定済みの計画、既定のホスト、出典の指定がない場合は見込みを受け付けません', async () => {
  const fixed = {reads: 2, changes: 0, required: ['inspect', 'other']};
  for (const config of [
    {readForecast: undefined},
    {selectReadings: undefined},
    {offerRead: undefined},
    {plan: fixed},
    {opening: 'assessed' as const}
  ]) {
    const {sent, questions} = await play([open], config);
    assert.deepEqual(sent, []);
    assert(!allows(questions[0]));
  }
  const {sent, receipt: r, views} = await play([next('inspect'), ready(1)], {plan: fixed});
  assert.deepEqual([sent, r.requiredReads, r.selectedReads], [['inspect-1'], 2, undefined]);
  assert.deepEqual(views[1].status.pendingRequired, ['other']);
  assert.equal(views[1].workEstimate, undefined);
});

test('ホストが明示した最低件数と指定先は、別の読取を済ませても満たすまで残ります', async () => {
  for (const condition of [
    {reads: 3, required: ['inspect']},
    {reads: 2, required: ['inspect', 'compare']}
  ]) {
    const fixed = {...condition, changes: 0};
    for (const complete of [false, true]) {
      const {
        receipt: r,
        questions,
        sent,
        views
      } = await play(
        [
          next('inspect'),
          next('other'),
          ...(complete ? [next('compare')] : []),
          complete ? ready(1, 2, 3) : ready(1, 2)
        ],
        {plan: fixed}
      );
      assert(questions.every(q => !allows(q)));
      assert(views.every(v => !v.workEstimate));
      assert.deepEqual(views[2].plan, fixed);
      assert(!closeAllowed(questions[2]));
      assert.equal(r.requiredReads, condition.reads);
      assert.deepEqual(sent, complete ? ['inspect-1', 'other-1', 'compare-1'] : ['inspect-1', 'other-1']);
      assert.equal(r.outcome === 'observed', complete);
      assert.equal(r.selectedReads, complete ? 3 : undefined);
    }
  }
});

test('重複キーや丸めで確定した件数・手段・見込みを上書きできません', async () => {
  const body = JSON.stringify(open);
  for (const ambiguous of [
    body.replace('"reads":1', '"reads":2,"re\\u0061ds":1'),
    body.replace('"fixedLookups":', '"fixedLookups":["compare"],"fixedLookups":'),
    body.replace('"estimate":', '"estimate":{"extraReads":5,"possibleReads":[]},"estimate":'),
    body.replace('"extraReads":3', '"extraReads":3.0000000000000000001'),
    body.replace('"reads":1', '"reads":1.0000000000000000001'),
    body.replace('"name":"inspect"', '"name":"update","name":"inspect"')
  ]) {
    assert.notEqual(body, ambiguous);
    const {sent, receipt: r} = await play([ambiguous, ready(1)]);
    assert.deepEqual([sent, r.calls, r.turns, r.decision], [[], 0, 1, 'invalid']);
  }
  const extra = JSON.stringify(next('other')).replace(
    '"extension":[]',
    '"extension":[{"reads":1,"required":["compare"]}],"extension":[]'
  );
  const {sent, receipt: r} = await play([open, extra, ready(1)]);
  assert.deepEqual([sent, r.turns, r.decision], [['inspect-1'], 2, 'invalid']);
});
test('同じ数を表す表記や文字列内の引用符を重複した宣言と取り違えません', async () => {
  const body = JSON.stringify({
    ...open,
    actions: [{name: 'inspect', argumentsJson: JSON.stringify({n: 1, note: '文字列 "reads":3'})}]
  })
    .replace('"reads":1', '"reads":1e0')
    .replace('"extraReads":3', '"extraReads":3.0');
  const {receipt: r, sent} = await play([body, ready(1)]);
  assert.deepEqual([r.outcome, r.requiredReads, sent], ['observed', 1, ['inspect-1']]);
});
test('初手の形式を訂正しても計画の宣言は一度だけ受け付けます', async () => {
  const {receipt: r, sent, questions, views} = await play(['{', open, ready(1)]);
  assert.deepEqual([r.outcome, sent, r.turns, r.calls], ['observed', ['inspect-1'], 3, 1]);
  assert.deepEqual(questions.map(allows), [true, true, false]);
  assert.equal(views[1].workEstimate, undefined);
  assert.equal(views[1].status.openingFailure, 'syntax');
  assert.equal(views[2].workEstimate.totalReads, 4);
});
test('調査を見送る判断と変更の計画は見込みが空の場合だけ通常どおり扱います', async () => {
  const stop = {...open, actions: [], outcome: 'blocked_permission', estimate: none};
  const {receipt: r} = await play([stop]);
  assert.deepEqual([r.calls, r.decision, r.openingConcern], [0, 'declined', 'blocked_permission']);
  const change = {...open, estimate: none, plan: {...plan, changes: 1, changeTools: ['update']}};
  const pause = {outcome: 'blocked', actions: [], inspection: [], extension: [], focus: []};
  const {
    views,
    receipt: after,
    sent
  } = await play([change, pause], {
    limits: {calls: 5, turns: 5, changes: 1},
    writer: {
      principal: 'owner',
      approve() {
        assert.fail('未提案');
      },
      lookup() {
        assert.fail('未実行');
      }
    }
  });
  assert.deepEqual([sent, after.requiredChanges, after.changes], [['inspect-1'], 1, 0]);
  assert.equal(views[1].workEstimate, undefined);
  assert.deepEqual(views[1].plan, {reads: 1, changes: 1, required: ['inspect', 'update']});
});
test('想定先は変更、無許可の取得、強制的な転送、出典の代用を許可しません', async () => {
  for (const second of [
    next('update'),
    next('private'),
    ready(),
    ready(2),
    {...ready(1), focus: [{index: 1, from: 0, find: '別の記号'}]}
  ]) {
    const {sent, receipt: r} = await play([open, second]);
    assert.deepEqual([sent, r.changes, r.selectedReads], [['inspect-1'], 0, undefined]);
    assert.notEqual(r.outcome, 'observed');
  }
});
test('説明取得の件数と任意の読取の想定を分け、必須の取得が完結するまで回答に進みません', async () => {
  const first = {...open, plan: {...plan, fixedLookups: ['details', 'inspect']}, actions: [read('details')]};
  const {views, questions, sent, receipt: r} = await play([first, next('inspect'), ready(2)]);
  assert.deepEqual(
    [r.outcome, r.requiredReads, r.reads, r.calls, sent],
    ['observed', 1, 1, 2, ['details-1', 'inspect-1']]
  );
  assert(!closeAllowed(questions[1]));
  assert.equal(views[1].status.pendingReads, 1);
  assert.deepEqual(views[1].status.pendingRequired, ['inspect']);
  assert.equal(views[2].workEstimate.outstandingLookups, 2);
});
