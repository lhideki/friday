import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {collectReadings, readingNotice} from '../../src/tools/operations/readings.ts';

const read = (id: string) => ({name: 'query', argumentsJson: JSON.stringify({id})});
const use = (id: string) => ({outcome: 'next', actions: [read(id)], focus: [], sources: [], extension: []});
const start = use('first');
const stop = {...start, outcome: 'blocked', actions: []};
const final = {...stop, outcome: 'ready', sources: [1, 2]};
const missed = {index: 1, from: 0, find: '存在しない値'};
const bad = {...use('discarded'), focus: [missed]};
const pick = {index: 1, from: 0, find: '元の位置🌲'};
const fresh = {...use('second'), focus: [pick]};
async function play(steps: unknown[], override: Partial<LocalActions> = {}) {
  const prompts: string[] = [];
  const sent: string[] = [];
  const host: LocalActions = {
    mission: '最新の二つの資料の記号を比べます。',
    plan: {changes: 0, reads: 1, required: ['query']},
    limits: {changes: 0, turns: 4, calls: 2},
    selectReadings: 'required',
    reconsiderRead: 'followup',
    guideReads: 'routes',
    tools: [
      {name: 'query', kind: 'read', signature: 'id'},
      {name: 'update', kind: 'change', signature: 'id'},
      {name: 'describe', kind: 'describe', signature: 'id'}
    ],
    invoke: async call => {
      const id = JSON.parse(call.argumentsJson).id;
      sent.push(id);
      if (id === 'fragment') return {ok: true, data: '不完全', truncated: true};
      return {ok: true, data: id === 'first' ? '元の位置🌲の記号' : 'もう一つの記号', truncated: false};
    },
    select: async ({prompt}) => {
      prompts.push(prompt);
      const reply = steps.shift();
      return typeof reply === 'string' ? reply : JSON.stringify(reply ?? stop);
    },
    ...override
  };
  const result = await runOperations(localActions(host), new AbortController().signal);
  const views = prompts.map(t => JSON.parse(t.split('\n').at(-1)!));
  return {...result, sent, prompts, views};
}

test('必要な読取数を満たした後も誤った保持案を破棄し、新たな提案だけを実行します', async () => {
  const {receipt: r, events, sent, views, prompts} = await play([start, bad, fresh, final]);
  assert.deepEqual([r.outcome, r.calls, r.turns, r.readCorrection, r.selectedReads], ['observed', 2, 4, 'focus', 2]);
  assert.deepEqual(sent, ['first', 'second']);
  assert.deepEqual(
    views.map(t => t.status.readCorrection),
    [undefined, undefined, 'focus', undefined]
  );
  assert.deepEqual(
    [views[2].coverage.minimumMet, views[2].remainingDecisions, views[2].status.remaining],
    [true, 2, 1]
  );
  assert.deepEqual(views[3].coverage.kept, [1]);
  assert.doesNotMatch(JSON.stringify([prompts, r, events]), /discarded|存在しない値/);
  const shown = readingNotice(collectReadings(events), '', 2000);
  assert.match(shown, /元の位置🌲/);
  assert.match(shown, /もう一つの記号/);
});
test('追加の取得に根拠番号を混ぜた提案を破棄し、取得済みの根拠だけで確定し直せます', async () => {
  const {receipt: r, sent, views} = await play([start, {...use('discarded'), sources: [1]}, {...final, sources: [1]}]);
  assert.deepEqual([r.outcome, r.turns, r.readCorrection, r.selectedReads], ['observed', 3, 'sources', 1]);
  assert.equal(views[2].status.readCorrection, 'sources');
  assert.deepEqual(sent, ['first']);
});
test('未達時と達成後で訂正の許可は一度だけ共有し、再送はしません', async () => {
  const {
    receipt: r,
    sent,
    views
  } = await play([start, bad, fresh, bad, use('third'), final], {
    plan: {changes: 0, reads: 2, required: []},
    limits: {turns: 6, calls: 4, changes: 0}
  });
  assert.deepEqual([r.outcome, r.decision, r.turns, r.readCorrection], ['blocked', 'invalid', 4, 'focus']);
  assert.deepEqual(sent, ['first', 'second']);
  assert.equal(views[3].coverage.minimumMet, true);
});
test('訂正後の辞退、不正な回答や同じ不一致を別の新しい読取に置き換えません', async () => {
  for (const step of [stop, '{', bad, {...final, sources: [1], focus: [missed]}]) {
    const {receipt: r, sent} = await play([start, bad, step, use('extra'), final], {
      limits: {calls: 3, turns: 6, changes: 0}
    });
    assert.deepEqual([r.turns, r.readCorrection, r.outcome], [3, 'focus', 'blocked']);
    assert.deepEqual(sent, ['first']);
  }
});
test('訂正の明示がない場合と以前の設定または操作と判断の余裕がない場合は追加で判断しません', async () => {
  const limits = (turns: number, calls: number) => ({turns, calls, changes: 0});
  for (const override of [
    {reconsiderRead: undefined},
    {reconsiderRead: 'once'},
    {limits: limits(3, 2)},
    {limits: limits(4, 1)}
  ] as const) {
    const {receipt: r, sent} = await play([start, bad, fresh, final], override);
    assert.deepEqual([r.turns, r.readCorrection, r.decision], [2, undefined, 'invalid']);
    assert.deepEqual(sent, ['first']);
  }
});
test('範囲外の根拠、未許可の操作、説明、変更、計画の追加や不明な構文を訂正の機会にしません', async () => {
  for (const step of [
    {...bad, focus: [{...missed, index: 3}]},
    {...bad, sources: [3]},
    {...bad, actions: []},
    ...['update', 'describe', 'other'].map(name => ({...bad, actions: [{...read('no'), name}]})),
    {...bad, actions: [{name: 'query', argumentsJson: '{'}]},
    {...bad, extension: [{reads: 1, required: []}]},
    {...final, sources: [1], focus: [missed]},
    '{'
  ]) {
    const {receipt: r, sent} = await play([start, step, fresh, final]);
    assert.deepEqual([r.turns, r.readCorrection, r.decision], [2, undefined, 'invalid']);
    assert.deepEqual(sent, ['first']);
  }
});
test('途中で切れた観測の保持を訂正せず、根拠にも選べません', async () => {
  const other = {...bad, focus: [{index: 2, from: 0, find: '不完全'}]};
  const {receipt: r, sent} = await play([start, use('fragment'), other, fresh, final], {
    limits: {calls: 4, turns: 6, changes: 0}
  });
  assert.deepEqual([r.turns, r.readCorrection, r.decision, r.selectedReads], [3, undefined, 'invalid', undefined]);
  assert.deepEqual(sent, ['first', 'fragment']);
});
test('必須の説明だけが残る段階を必須作業の完了と混同しません', async () => {
  const {receipt: r, sent} = await play([start, bad, fresh, final], {
    limits: {calls: 4, turns: 6, changes: 0},
    plan: {reads: 1, changes: 0, required: ['describe']}
  });
  assert.deepEqual([r.turns, r.readCorrection, r.decision], [2, undefined, 'invalid']);
  assert.deepEqual(sent, ['first']);
});
