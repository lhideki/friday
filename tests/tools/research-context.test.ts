import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type ActionQuestion} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {collectReadings, readingNotice} from '../../src/tools/operations/readings.ts';
import type {ReadingRequest} from '../../src/tools/operations/contract.ts';

const read = (id: string) => ({name: 'inspect', argumentsJson: JSON.stringify({id})});
const a = '☁️'.repeat(300) + '照合点前📖' + '書'.repeat(800) + '照合点後🌷' + '日'.repeat(700);
const b = '別'.repeat(3170) + '照合先🍃' + '𩸽'.repeat(100);
const first = {index: 1, from: 0, find: '照合点前📖'},
  second = {index: 1, from: 0, find: '照合点後🌷'};
const last = {index: 2, from: 0, find: '照合先🍃'};
const query = (name: string, focus: ReadingRequest[] = []) => ({
  outcome: 'next',
  actions: [read(name)],
  extension: [],
  sources: [],
  focus
});
const end = (focus: ReadingRequest[] = []) => ({outcome: 'ready', sources: [1, 2], focus});
const view = (q: ActionQuestion) => JSON.parse(q.prompt.split('\n').at(-1)!);
async function play(replies: unknown[], turns = 3, partial = false, paged = false, latest = b) {
  const questions: ActionQuestion[] = [];
  let sends = 0,
    pages = 0;
  const {receipt, events} = await runOperations(
    localActions({
      plan: {reads: 2, changes: 0, required: ['inspect']},
      mission: '対象を照合し、双方の記載を教えてください。',
      tools: [
        {name: 'inspect', kind: 'read', signature: 'id'},
        {name: 'replace', kind: 'change', signature: 'id, data'}
      ],
      selectReadings: 'required',
      limits: {turns, changes: 0, calls: 5},
      autoPage: 'batch',
      select: async q => {
        questions.push(q);
        assert(Buffer.byteLength(JSON.stringify(view(q).events)) <= 12600);
        return JSON.stringify(replies.shift());
      },
      invoke: async (call, _signal, ticket, snapshot) => {
        sends++;
        assert(!ticket);
        if (call.argumentsJson === read('a').argumentsJson) return {ok: true, data: a, truncated: partial};
        assert.equal(call.argumentsJson, read('b').argumentsJson);
        if (paged)
          return {
            ok: true,
            data: b.slice(0, 2000),
            truncated: true,
            page: {snapshot: snapshot!, length: Array.from(b).length}
          };
        return {ok: true, data: latest, truncated: false};
      },
      readPage: async p => {
        pages++;
        assert.equal(p.from, 2000);
        return {...p, data: b.slice(2000)};
      }
    }),
    new AbortController().signal
  );
  return {receipt, questions, events, sends, pages};
}
test('追加取得の直前に指定した二箇所と最新の原文を同時に照合し、最後の判断に新しい操作を提示しません', async () => {
  const {questions, receipt, sends, events} = await play([
    query('a'),
    query('b', [first, second]),
    end([first, second, last])
  ]);
  assert.equal(receipt.outcome, 'observed');
  assert.equal(receipt.selectedReads, 2);
  assert.deepEqual([receipt.calls, receipt.turns, sends], [2, 3, 2]);
  const q = questions.at(-1)!;
  assert.deepEqual(q.format.json_schema.schema.required.toSorted(), ['focus', 'outcome', 'sources']);
  const {tools, events: rows, coverage} = view(q);
  assert.deepEqual(tools, []);
  assert.deepEqual(coverage.kept, [1]);
  assert.deepEqual(coverage.whole, [1, 2]);
  assert.equal(rows[1].data, b);
  assert.equal(rows[0].argumentsJson, read('a').argumentsJson);
  assert.equal(rows[0].omitted, true);
  for (const [i, ref] of [first, second].entries()) {
    const w = rows[0].windows[i];
    assert.ok(w.data.includes(ref.find));
    assert.equal(w.data, Array.from(a).slice(w.start, w.end).join(''));
  }
  const packet = readingNotice(collectReadings(events), '依頼', 2400);
  for (const x of [first, second, last]) assert.ok(packet.includes(x.find));
  assert.doesNotMatch(JSON.stringify(receipt), /照合|inspect|find|arguments/);
});
test('同じ観測を保持したまま別の読取の末尾を取得しても検査枠を増やしません', async () => {
  const result = await play([query('a'), query('b', [second]), end([second, last])], 4, false, true);
  assert.equal(result.receipt.outcome, 'observed');
  assert.deepEqual([result.receipt.calls, result.receipt.turns, result.pages, result.sends], [3, 4, 1, 2]);
  const {events: rows, coverage} = view(result.questions.at(-1)!);
  assert.deepEqual(coverage.kept, [1]);
  assert.ok(rows[0].window.data.includes(second.find));
  assert.ok(rows[1].window.data.includes(last.find));
  assert.equal(rows[1].truncated, false);
});
test('保持の指定が途中切れ、未取得、範囲外、検索不一致なら次の操作を送りません', async () => {
  for (const [p, cut] of [
    [first, true],
    [last, false],
    [{...second, from: 20000}, false],
    [{...first, find: '不明な照合点'}, false]
  ] as const) {
    const result = await play([query('a'), query('b', [p]), end()], 3, cut);
    assert.equal(result.sends, 1);
    assert.equal(result.receipt.outcome, 'blocked');
    assert.equal(result.receipt.decision, 'invalid');
  }
});
test('最後の判断は根拠の指定を維持し、辞退と再操作の要求を区別します', async () => {
  for (const [reply, decision] of [
    [{outcome: 'blocked', sources: [], focus: []}, 'declined'],
    [query('a'), 'invalid'],
    [{...end(), actions: [read('a')]}, 'invalid'],
    [{outcome: 'ready', focus: [], sources: []}, 'invalid']
  ] as const) {
    const result = await play([query('a'), query('b'), reply]);
    assert.deepEqual([result.receipt.outcome, result.receipt.decision, result.sends], ['blocked', decision, 2]);
    assert.deepEqual(view(result.questions[2]).tools, []);
  }
});
test('全文が収まれば抜粋せず、保持しきれなくても新しい全文や引数を落としません', async () => {
  for (const bothFit of [false, true]) {
    const latest = '日'.repeat(bothFit ? 120 : 4095) + last.find;
    const {receipt, questions} = await play(
      [query('a'), query('b', [first]), end([first, last])],
      3,
      false,
      false,
      latest
    );
    assert.equal(receipt.outcome, 'observed');
    const {events, coverage} = view(questions[2]);
    assert.deepEqual(coverage.kept, bothFit ? [1] : []);
    assert.equal(events[0].data, bothFit ? a : undefined);
    assert.equal(events[1].data, latest);
    assert.equal(events[1].argumentsJson, read('b').argumentsJson);
  }
});
test('残り幅が小さければ抜粋を縮めて以前の照合点と新しい全文を保ちます', async () => {
  for (const char of ['行', '𩸽', '"', '\\']) {
    const latest = char.repeat(Math.floor(11000 / (Buffer.byteLength(JSON.stringify(char)) - 2))) + last.find;
    const {receipt, questions} = await play(
      [query('a'), query('b', [first]), end([first, last])],
      3,
      false,
      false,
      latest
    );
    const {events, coverage} = view(questions[2]);
    assert.deepEqual(coverage.kept, [1]);
    assert.ok(events[0].window.data.includes(first.find));
    assert.equal(events[1].data, latest);
    assert.equal(receipt.calls, 2);
    assert.equal(receipt.outcome, 'observed');
  }
});
test('次の判断のための抜粋をさらに後の判断へ持ち越しません', async () => {
  const review = {outcome: 'review', actions: [], extension: [], sources: [], focus: [last]};
  const result = await play(
    [query('a'), query('b', [first]), review, {...end([first, last]), extension: [], actions: []}],
    4
  );
  assert.equal(result.receipt.outcome, 'observed');
  assert.deepEqual(view(result.questions[2]).coverage.kept, [1]);
  assert.deepEqual(view(result.questions[3]).coverage.kept, []);
  assert.equal(result.receipt.reviews, 1);
  assert.equal(result.sends, 2);
});
