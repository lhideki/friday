import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations, fulfilled} from '../../src/tools/operations/session.ts';
import {explainOperations} from '../../src/runtime/local-operations.ts';
import type {Choice, LocalProgram} from '../../src/tools/operations/contract.ts';

const plan = {reads: 1, changes: 0, required: ['lookup']};
const lookup = {name: 'lookup', argumentsJson: '{"ref":"内訳"}'};
const first = {plan, outcome: 'next', actions: [lookup]};
const stop = {outcome: 'stop_target', actions: [], extension: [], sources: [], focus: []};
const reasons = [
  'stop_target',
  'stop_coverage',
  'stop_detail',
  'stop_conflict',
  'stop_tool',
  'stop_capacity',
  'stop_access',
  'stop_safety',
  'stop_other'
];

async function run(replies: unknown[], opts: Partial<LocalActions> = {}) {
  const prompts: string[] = [],
    offered: string[][] = [],
    sent: string[] = [];
  const host = localActions({
    opening: 'assessed',
    assessReads: 'reasons',
    selectReadings: 'required',
    mission: '保管した内訳と請求の合計を照合してください。',
    limits: {calls: 5, changes: 0, turns: 4},
    tools: [
      {name: 'lookup', kind: 'read', signature: 'ref'},
      {name: 'change', kind: 'change', signature: 'ref'}
    ],
    async invoke(call, _, ticket) {
      assert(!ticket);
      sent.push(call.argumentsJson);
      return {ok: true, truncated: false, data: '識別用の非公開本文'};
    },
    async select({prompt, format}) {
      prompts.push(prompt);
      const props = format.json_schema.schema.properties as Record<string, {enum?: string[]}>;
      offered.push(props.outcome.enum ?? []);
      assert.equal(format.json_schema.strict, true);
      return JSON.stringify(replies.shift());
    },
    ...opts
  });
  const {receipt: r} = await runOperations(host, new AbortController().signal);
  return {r, prompts, offered, sent};
}

test('読取後の見送りは申告された理由と実際の上限を分け、理由から操作や成功を導きません', async () => {
  const messages = new Set<string>();
  for (const outcome of reasons) {
    const {r, prompts, offered, sent} = await run([first, {...stop, outcome}, first]);
    assert.deepEqual(
      [r.outcome, r.decision, r.readConcern, r.openingConcern, r.shortfall, r.reads, r.calls, r.turns],
      ['blocked', 'declined', outcome, undefined, undefined, 1, 1, 2]
    );
    assert(!fulfilled(r));
    assert.equal(sent.length, 1);
    assert(!offered[0].includes(outcome));
    assert(offered[1].includes(outcome) && !offered[1].includes('blocked'));
    assert.match(prompts[1], /次の読取|再表示/);
    assert(prompts[1].includes(outcome));
    const message = explainOperations(r);
    assert.match(message, /申告/);
    assert.doesNotMatch(message + JSON.stringify(r), /内訳|識別用|lookup/);
    messages.add(message);
  }
  assert.equal(messages.size, reasons.length);
});

test('最後は完了と見送りだけを提示し、取得時の途中切れは完了の根拠にできません', async () => {
  const opts: Partial<LocalActions> = {limits: {calls: 3, turns: 2, changes: 0}};
  const last = {outcome: 'stop_coverage', focus: [], sources: []};
  const {r, offered, prompts} = await run([first, last], opts);
  assert.equal(r.readConcern, 'stop_coverage');
  assert.deepEqual(new Set(offered[1]), new Set(['ready', ...reasons]));
  assert(!prompts[1].includes('次の読取'));
  const extra = {...stop, outcome: 'next', actions: [{...lookup, argumentsJson: '{"ref":"別紙"}'}]};
  const cut = await run([first, extra, {...last, outcome: 'ready', sources: [2]}], {
    limits: {calls: 3, turns: 3, changes: 0},
    invoke: async call => ({ok: true, truncated: call.argumentsJson !== lookup.argumentsJson, data: '資料'})
  });
  assert.equal(cut.offered.length, 3);
  assert(cut.offered[2].includes('stop_detail'));
  assert.equal(cut.r.decision, 'invalid');
  assert(!cut.r.readConcern);
});

test('停止に操作、保持箇所、出典、計画や自由文を混ぜると受理しません', async () => {
  for (const extra of [
    {actions: [lookup]},
    {sources: [1]},
    {focus: [{index: 1, from: 0, find: ''}]},
    {extension: [{reads: 1, required: []}]},
    {reason: '秘密'},
    {plan},
    {outcome: 'stop_unknown'}
  ]) {
    const {r, sent} = await run([first, {...stop, ...extra}]);
    assert.equal(r.decision, 'invalid');
    assert(!r.readConcern);
    assert.equal(sent.length, 1);
  }
});

test('初回、従来の設定、出典確認のない設定では調査の停止理由を受け取りません', async () => {
  const opening = await run([{outcome: 'stop_tool', actions: [], plan}]);
  assert.equal(opening.r.decision, 'invalid');
  for (const opts of [{assessReads: undefined}, {selectReadings: undefined}]) {
    const {r, offered} = await run([first, stop], opts);
    assert(!offered[1].includes(stop.outcome));
    assert(!r.readConcern);
    assert.equal(r.decision, 'invalid');
  }
  const legacy = await run([first, {...stop, outcome: 'blocked'}]);
  assert.equal(legacy.r.decision, 'declined');
  assert(!legacy.r.readConcern);
});

test('見送り以外では完全な根拠を選んで完了する経路と操作上限を変えません', async () => {
  const read = {...lookup, argumentsJson: '{"ref":"合計"}'};
  const answer = {...stop, outcome: 'ready', sources: [1, 2]};
  const extra = {...stop, outcome: 'next', actions: [read]};
  const a = await run([first, extra, answer], {assessReads: undefined});
  const b = await run([first, extra, answer]);
  assert.deepEqual(b.r, a.r);
  assert.deepEqual(b.sent, a.sent);
  assert.equal(b.r.outcome, 'observed');
  assert.equal(b.r.selectedReads, 2);
  assert.equal(b.prompts[0], a.prompts[0]);
  assert.deepEqual(b.offered[0], a.offered[0]);
});

test('直接の判断でも申告は許可した読取後の見送りだけに限ります', async () => {
  const decline = {kind: 'blocked', decision: 'declined', readConcern: 'stop_target'} as const;
  async function direct(input: Choice[], extra: Partial<LocalProgram> = {}) {
    const program: LocalProgram = {
      tools: [{name: 'lookup', kind: 'read'}],
      limits: {calls: 4, turns: 4, changes: 0},
      plan,
      assessReads: 'reasons',
      invoke: async () => ({ok: false}),
      choose: async () => input.shift()!,
      ...extra
    };
    return (await runOperations(program, new AbortController().signal)).receipt;
  }
  const action: Choice = {kind: 'next', actions: [lookup]};
  for (const r of [
    await direct([decline]),
    await direct([action, decline], {assessReads: undefined}),
    await direct([action, {...decline, decision: 'invalid'}]),
    await direct([action, {...decline, openingConcern: 'blocked_input'}]),
    await direct([action, {...decline, readConcern: 'not_a_reason'} as unknown as Choice])
  ]) {
    assert.equal(r.outcome, 'invalid');
    assert(!r.readConcern);
  }
  const r = await direct([action, decline]);
  assert.equal(r.readConcern, 'stop_target');
  assert.equal(r.failures, 1);
});

test('変更を含む計画で読取を行っても調査専用の停止区分を提示・受理しません', async () => {
  const edit = {...first, plan: {...plan, changes: 1, required: ['lookup', 'change']}};
  const {r, offered, sent} = await run(
    [edit, {outcome: 'stop_target', actions: [], inspection: [], focus: [], extension: []}],
    {
      limits: {calls: 6, turns: 5, changes: 1},
      writer: {
        principal: 'local',
        readbacks: [{change: 'change', reads: ['lookup']}],
        approve: () => assert.fail('停止の申告は操作を提案しません'),
        lookup: () => undefined
      }
    }
  );
  assert.equal(offered.length, 2);
  assert(offered[1].includes('blocked'));
  assert(!offered[1].some(x => reasons.includes(x)));
  assert.equal(r.decision, 'invalid');
  assert(!r.readConcern);
  assert.equal(sent.length, 1);
  assert.equal(r.changes, 0);
});
test('同じ読取の続きがある場合は再取得を選べます。停止理由は最終操作や根拠に混ぜません', async () => {
  const more = {...stop, outcome: 'more', focus: [{index: 1, from: 2, find: ''}]};
  const last = {outcome: 'ready', focus: [], sources: [1]};
  const {r, offered} = await run([first, more, last], {
    limits: {calls: 2, turns: 3, changes: 0},
    invoke: async (_c, _s, _t, snapshot) => ({
      ok: true,
      truncated: true,
      data: '前🌙',
      page: {snapshot: snapshot!, length: 4}
    }),
    readPage: async request => ({...request, data: '後⭐'})
  });
  assert(offered[1].includes('more') && offered[1].includes('stop_coverage'));
  assert.equal(r.outcome, 'observed');
  assert.deepEqual([r.calls, r.pageCalls, r.selectedReads, r.readConcern], [2, 1, 1, undefined]);
});
