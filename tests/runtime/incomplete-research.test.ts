import assert from 'node:assert/strict';
import test from 'node:test';
import {Runtime} from '../../src/runtime/runtime.ts';
import type {LocalGrant} from '../../src/runtime/local-operations.ts';
import {missionInput} from '../../src/server/input.ts';
import {fakeProvider, generationRequest} from '../fixtures/research-fixture.ts';

const mission = 'In the local workspace, compare the requested records and report what you can verify.';
const sections = [{heading: 'Result', body: 'Report'}],
  title = 'Read records',
  summary = 'Result of the check';
const replies = {
  T1: {title, summary, points: ['Read available records.'], criteria: ['Check coverage.']},
  T2: {sections},
  T3: {points: ['Review the evidence.']},
  T4: {title, summary, sections}
};
const read = {name: 'inspect', argumentsJson: '{"id":1}'};
type Case =
  | 'bad-page'
  | 'declined'
  | 'short'
  | 'incomplete'
  | 'invalid'
  | 'change'
  | 'unknown'
  | 'cancel'
  | 'settlement'
  | 'selected';
async function launch(strategy: 'single' | 'hierarchical', kind: Case, stop = true) {
  const {provider, chats} = await fakeProvider(undefined, replies, undefined, (_url, init) => {
    if (kind === 'settlement' && generationRequest(init).task === 'T3') throw Error('UNSETTLED_PRIVATE');
    return undefined;
  });
  const r = new Runtime({dir: ':memory:', provider, recover: false});
  const grant: LocalGrant = {
    mission,
    discloseReads: true,
    onUnavailable: 'stop',
    ...(stop ? {onIncompleteRead: 'stop' as const} : {}),
    open: () => ({
      tools: [
        {kind: 'read', name: 'inspect'},
        {kind: 'change', name: 'modify'}
      ],
      writer: {principal: 'local', approve: () => undefined, lookup: () => undefined},
      plan: {
        reads: kind === 'short' || kind === 'incomplete' ? 2 : 1,
        changes: kind === 'change' ? 1 : 0,
        required: kind === 'change' ? ['modify'] : ['inspect']
      },
      limits: {calls: kind === 'short' ? 2 : 6, turns: 4, changes: 1},
      choose: async ctx => {
        if (ctx.turns === 1) return {kind: 'next', actions: [read, {...read, argumentsJson: '{"id":2}'}]};
        if (kind === 'bad-page' && ctx.turns === 2) return {kind: 'more', index: 2, from: 3};
        if (kind === 'cancel') {
          r.control(id, 'cancel');
          throw Error('CANCEL_PRIVATE');
        }
        if (kind === 'selected') return {kind: 'ready', sources: [1]};
        if (kind === 'incomplete') return {kind: 'ready'};
        return {kind: 'blocked', decision: kind === 'invalid' ? 'invalid' : 'declined'};
      },
      readPage: async () => undefined,
      invoke: async (call, _signal, _ticket, snapshot) => {
        if (call.argumentsJson === read.argumentsJson) return {ok: true, data: 'ACTUAL_PRIVATE', truncated: false};
        if (kind === 'bad-page')
          return {ok: true, data: '欠けた', truncated: true, page: {length: 5, snapshot: snapshot!}};
        if (kind === 'unknown') throw Error('UNKNOWN_PRIVATE');
        if (kind === 'short') return {ok: false, failure: 'execution'};
        return {ok: true, data: 'FRAGMENT_PRIVATE', truncated: true};
      }
    })
  };
  const options = missionInput.parse({
    mission,
    strategy,
    agentTools: true,
    languageRoles: true,
    allowJoins: strategy !== 'single',
    budget: 1500000,
    seconds: 210,
    onIncompleteRead: 'stop'
  });
  assert.ok(!('onIncompleteRead' in options));
  const id = r.startLocal(options, grant);
  if (stop) delete grant.onIncompleteRead;
  else grant.onIncompleteRead = 'stop';
  try {
    const s = await r.wait(id);
    const trace = r.read(id);
    const answer = r.textFiles(id, s.rev, s.iteration)['answer.json'];
    assert.doesNotMatch(JSON.stringify(trace), /PRIVATE/);
    return {s, events: trace.events, answer, drafts: chats.filter(x => ['T2', 'T4'].includes(x.task))};
  } finally {
    r.close();
  }
}
for (const strategy of ['single', 'hierarchical'] as const) {
  test(strategy + ' で調査を達成できない場合に原稿の生成を省き、残りの確認事項と精算を保ちます', async () => {
    for (const kind of ['declined', 'short', 'incomplete'] as const) {
      const {s, events, answer, drafts} = await launch(strategy, kind);
      assert.equal(s.status, 'failed');
      assert.equal(s.observation?.stop, 'operations');
      assert.equal(s.observation.phase, 'execution');
      assert.equal(s.reports.length, 1);
      assert.equal(s.reports[0].ok, false);
      assert.match(s.reports[0].name, kind === 'declined' ? /完全な読取 1.*最低 1/ : /完全な読取 1.*最低 2/);
      assert.match(s.reports[0].name, kind === 'short' ? /失敗 1/ : /途中切れ 1/);
      assert.ok(s.observation.text.includes(s.reports[0].name));
      assert.equal(s.localOperations?.receipt?.reads, 1);
      assert.equal(s.localOperations?.receipt?.changes, 0);
      assert.equal(answer, undefined);
      assert.equal(drafts.length, 0);
      assert.ok(!s.done.includes('T2'));
      assert.deepEqual([s.reserved, s.unsent, s.inflight], [0, {}, []]);
      assert.equal(
        s.cost,
        events.reduce((sum, e) => sum + (e.type === 'usage' ? (e.cost ?? 0) : 0), 0)
      );
      assert.ok(s.cost > 0);
      const after = events.slice(events.findIndex(e => e.type === 'local_operations') + 1);
      assert.ok(!after.some(e => e.type === 'retry' || e.type === 'start'));
    }
  });
  test(strategy + ' で調査が成立した場合と停止を選ばない場合には原稿を作成します', async () => {
    const normal = await launch(strategy, 'declined', false);
    const stop = await launch(strategy, 'declined');
    assert.equal(normal.s.status, 'failed');
    assert.ok(normal.drafts.some(x => x.task === 'T2' && x.prompt.includes('ACTUAL_PRIVATE')));
    assert.ok(normal.s.cost > stop.s.cost);
    assert.deepEqual(normal.s.localOperations?.receipt, stop.s.localOperations?.receipt);
    const ok = await launch(strategy, 'selected');
    assert.ok(ok.drafts.some(x => x.task === 'T2' && x.prompt.includes('ACTUAL_PRIVATE')));
    assert.equal(ok.s.status, 'completed');
    assert.ok(ok.answer);
  });
}
test('不明な読取失敗、判断形式の不備、変更を伴う計画は従来の報告対象に残します', async () => {
  for (const kind of ['unknown', 'invalid', 'change', 'bad-page'] as const) {
    const {s, drafts} = await launch('single', kind);
    assert.equal(s.status, 'failed');
    assert.ok(
      drafts.some(x => x.task === 'T4'),
      kind
    );
    if (kind === 'bad-page') assert.equal(s.localOperations?.receipt?.failures, 1);
    assert.equal(s.reserved, 0);
    assert.doesNotMatch(JSON.stringify(drafts), /UNKNOWN_PRIVATE|FRAGMENT_PRIVATE/);
  }
});
test('調査の停止と競合する中止や未精算の通信を隠しません', async () => {
  const aborted = await launch('single', 'cancel');
  assert.equal(aborted.s.status, 'cancelled');
  assert.equal(aborted.s.localOperations?.receipt, undefined);
  const {s, events, drafts} = await launch('hierarchical', 'settlement');
  const peer = events.findLast(e => e.type === 'model_call' && e.task === 'T3');
  assert.ok(peer?.cap);
  assert.equal(s.status, 'failed');
  assert.deepEqual(s.inflight, ['T3']);
  assert.equal(s.observation?.stop, 'unsettled');
  assert.equal(s.reserved, peer.cap);
  assert.equal(drafts.length, 0);
});
