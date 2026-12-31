import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type ActionQuestion, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {collectReadings, readingNotice} from '../../src/tools/operations/readings.ts';

const call = (id: string) => ({name: 'read', argumentsJson: JSON.stringify({id})});
const point = {index: 1, from: 0, find: '検査位置📖'};
const rejected = {
  outcome: 'next',
  focus: [{...point, find: '消える文字列'}],
  extension: [],
  actions: [call('DONOTDISPATCH')],
  sources: []
};
const read = (id: string) => ({...rejected, actions: [call(id)], focus: []});
const next = {...read('b'), focus: [point]};
const ready = {outcome: 'ready', sources: [1, 2], focus: [], actions: [], extension: []};
const view = (q: ActionQuestion) => JSON.parse(q.prompt.split('\n').at(-1)!);
async function play(decisions: unknown[], extra: Partial<LocalActions> = {}) {
  const inputs: ActionQuestion[] = [];
  const sent: string[] = [];
  const program = localActions({
    mission: '照合した二件の記号を確認してください。',
    plan: {reads: 2, changes: 0, required: ['read']},
    tools: [
      {kind: 'read', name: 'read', signature: 'id'},
      {kind: 'change', name: 'edit', signature: 'id'}
    ],
    selectReadings: 'required',
    reconsiderRead: 'once',
    limits: {calls: 3, turns: 5, changes: 0},
    async invoke(request) {
      const id = JSON.parse(request.argumentsJson).id;
      sent.push(id);
      return {ok: true, truncated: false, data: id === 'a' ? '検査位置📖a' : '検査位置📖b'};
    },
    async select(q) {
      assert(Buffer.byteLength(JSON.stringify(view(q).events)) <= 12600);
      inputs.push(q);
      const decision = decisions.shift();
      return typeof decision === 'string' ? decision : JSON.stringify(decision);
    },
    ...extra
  });
  const result = await runOperations(program, new AbortController().signal);
  return {...result, inputs, sent};
}
test('保持箇所が一致しないとき元の提案を破棄し、一判断を消費して新しい読取だけを受け付けます', async () => {
  const {inputs, sent, events, receipt} = await play([read('a'), rejected, next, ready], {
    limits: {turns: 4, calls: 2, changes: 0}
  });
  assert.equal(receipt.outcome, 'observed');
  assert.equal(receipt.readCorrection, 'focus');
  assert.deepEqual([receipt.turns, receipt.calls, receipt.selectedReads], [4, 2, 2]);
  assert.deepEqual(sent, ['a', 'b']);
  assert.deepEqual(
    inputs.map(q => view(q).status.readCorrection),
    [undefined, undefined, 'focus', undefined]
  );
  const again = view(inputs[2]);
  assert.equal(again.remainingDecisions, 2);
  assert.equal(again.status.pendingReads, 1);
  assert.deepEqual(again.coverage.kept, []);
  assert.deepEqual(view(inputs[3]).coverage.kept, [1]);
  assert.match(inputs[2].prompt, /未実行/);
  assert.doesNotMatch(JSON.stringify([inputs, receipt, events]), /DONOTDISPATCH|消える文字列/);
  assert.match(readingNotice(collectReadings(events), '記号', 2000), /検査位置📖b/);
});
test('同じ観測を末尾まで取得した場合は絞った表示の失敗後も自動継続と最後の照合を判断枠に含めます', async () => {
  const original = 'あ'.repeat(980) + '検査位置📖' + '表'.repeat(7000);
  const parts = Array.from(original);
  const actions: string[] = [];
  const pages: number[] = [];
  const result = await play([read('a'), rejected, next, {...ready, focus: [point]}], {
    mission: '二つの検査位置📖を照合して記号を答えてください。',
    guideReads: 'pending',
    autoPage: 'packed',
    limits: {turns: 5, calls: 5, changes: 0},
    invoke: async (op, _signal, _ticket, snapshot) => {
      const {id} = JSON.parse(op.argumentsJson);
      actions.push(id);
      if (id === 'a')
        return {
          ok: true,
          data: parts.slice(0, 2000).join(''),
          truncated: true,
          page: {snapshot: snapshot!, length: parts.length}
        };
      return {ok: true, data: '表の記録', truncated: false};
    },
    readPage: async page => {
      pages.push(page.from);
      return {...page, data: parts.slice(page.from, page.from + 2000).join('')};
    }
  });
  assert.equal(result.receipt.outcome, 'observed');
  assert.deepEqual(actions, ['a', 'b']);
  assert.deepEqual(pages, [2000, 4000, 6000]);
  assert.deepEqual(
    [result.receipt.calls, result.receipt.turns, result.receipt.automaticPageTurns, result.inputs.length],
    [5, 5, 1, 4]
  );
  assert.deepEqual(view(result.inputs[1]).coverage.whole, []);
  assert.deepEqual(view(result.inputs[1]).coverage.seen, [1]);
  assert(result.inputs[1].prompt.includes(point.find));
  assert.equal(view(result.inputs[2]).remainingDecisions, 2);
  assert.equal(view(result.inputs[2]).status.readCorrection, 'focus');
  assert.doesNotMatch(result.inputs[2].prompt, /review で範囲を確認/);
  const handoff = readingNotice(collectReadings(result.events), '記号', 1400);
  assert.match(handoff, /検査位置📖/);
  assert.match(handoff, /表の記録/);
  assert.doesNotMatch(handoff, /消える文字列|DONOTDISPATCH/);
});
test('訂正後にも表示していない範囲を選択できず、明示的な再表示で確認した後にだけ使えます', async () => {
  const unseen = {...point, find: '末尾の別の印'};
  const tail = '原文'.repeat(4100) + unseen.find;
  const options: Partial<LocalActions> = {
    invoke: async op => ({
      ok: true,
      data: op.argumentsJson === call('a').argumentsJson ? tail : '照合しました',
      truncated: false
    }),
    guideReads: 'pending'
  };
  const late = {...next, focus: [unseen]};
  const incomplete = await play([read('a'), rejected, late, ready], options);
  assert.equal(incomplete.receipt.decision, 'invalid');
  assert.equal(incomplete.receipt.calls, 1);
  const show = {...ready, sources: [], outcome: 'review', focus: [unseen]};
  const pass = await play([read('a'), rejected, show, late, {...ready, focus: [unseen]}], options);
  assert.equal(pass.receipt.outcome, 'observed');
  assert.equal(pass.receipt.calls, 2);
  assert.equal(pass.receipt.turns, 5);
  assert.match(pass.inputs[2].prompt, /review で範囲を確認/);
  assert(!pass.inputs.slice(0, 3).some(q => q.prompt.includes(unseen.find)));
  assert(pass.inputs[3].prompt.includes(unseen.find));
});
test('必要な件数を取得済みなら追加の保持訂正で判断を増やしません', async () => {
  const {receipt, sent} = await play([read('a'), rejected, next, ready], {
    plan: {reads: 1, changes: 0, required: ['read']}
  });
  assert.equal(receipt.decision, 'invalid');
  assert.equal(receipt.turns, 2);
  assert.equal(receipt.readCorrection, undefined);
  assert.deepEqual(sent, ['a']);
});

test('追加読取と回答の根拠指定が混ざったら、根拠を確定せず新しい判断で照合します', async () => {
  const wrong = {...next, sources: [1]};
  const {sent, receipt, inputs} = await play([read('a'), wrong, read('c'), ready]);
  assert.equal(receipt.outcome, 'observed');
  assert.equal(receipt.readCorrection, 'sources');
  assert.deepEqual(sent, ['a', 'c']);
  assert.deepEqual(view(inputs[2]).coverage.kept, []);
  assert.equal(view(inputs[2]).status.readCorrection, 'sources');
});
test('同じ判断の繰り返し、辞退や不明な応答を新しい操作の許可に変えません', async () => {
  const stop = {...ready, outcome: 'blocked', sources: []};
  for (const [bad, reason] of [
    [rejected, 'invalid'],
    [stop, 'declined'],
    [undefined, 'unavailable']
  ] as const) {
    const {sent, receipt, inputs} = await play([read('a'), rejected, bad, next, ready]);
    assert.equal(receipt.outcome, 'blocked');
    assert.equal(receipt.decision, reason);
    assert.equal(inputs.length, 3);
    assert.deepEqual(sent, ['a']);
  }
});
test('明示的な指定か判断枠がなければ、保持が一致しない時点で停止します', async () => {
  for (const extra of [{reconsiderRead: undefined}, {limits: {calls: 3, turns: 3, changes: 0}}]) {
    const {sent, receipt} = await play([read('a'), rejected, next, ready], extra);
    assert.equal(receipt.decision, 'invalid');
    assert.equal(receipt.readCorrection, undefined);
    assert.equal(receipt.turns, 2);
    assert.deepEqual(sent, ['a']);
  }
});
test('未知の対象、権限外の機能、条件追加、形式違反、完了宣言や途中切れの操作はやり直しません', async () => {
  for (const bad of [
    {...rejected, focus: [{...point, index: 2}]},
    {...rejected, sources: [2]},
    {...rejected, actions: [{...call('x'), name: 'edit'}]},
    {...rejected, actions: [{...call('x'), name: 'absent'}]},
    {...rejected, actions: [{...call('x'), argumentsJson: '{}{}'}]},
    {...rejected, actions: []},
    {...rejected, extension: [{reads: 1, required: []}]},
    {...rejected, focus: [{...point, from: -2}]},
    {...ready, focus: rejected.focus},
    '{'
  ]) {
    const {receipt, sent} = await play([read('a'), bad, next, ready]);
    assert.deepEqual([receipt.decision, receipt.turns, receipt.readCorrection], ['invalid', 2, undefined]);
    assert.deepEqual(sent, ['a']);
  }
  const {receipt} = await play([read('a'), rejected, next, ready], {
    invoke: async () => ({ok: true, truncated: true, data: '検査位置📖'})
  });
  assert.deepEqual([receipt.decision, receipt.turns, receipt.readCorrection], ['invalid', 2, undefined]);
});
