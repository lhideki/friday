import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type ActionQuestion, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {collectReadings, readingNotice} from '../../src/tools/operations/readings.ts';

const mark = '見出し📌';
const fact = '資料の符号「♧」';
const prefix = '旧欄' + mark + '古い記号' + 'あ🌸'.repeat(3200) + '\n';
const original = prefix + mark + fact + '文'.repeat(410);
const action = (id: string) => ({name: 'lookup', argumentsJson: JSON.stringify({id})});
const next = (id: string, focus: unknown[] = []) => ({
  outcome: 'next',
  actions: [action(id)],
  extension: [],
  focus,
  sources: []
});
const pick = (turn: number, find = mark, index = 1) => ({turn, find, index});
const ready = (focus: unknown[], sources = [1, 2]) => ({outcome: 'ready', sources, focus});
const view = (q: ActionQuestion) => JSON.parse(q.prompt.split('\n').at(-1)!);
const supports = (q: ActionQuestion) =>
  JSON.stringify(q.format.json_schema.schema.properties.focus ?? {}).includes('"turn"');

async function run(answers: unknown[], extra: Partial<LocalActions> = {}, first = original) {
  const sent: string[] = [],
    pages: number[] = [],
    questions: ActionQuestion[] = [];
  const chars = Array.from(first);
  const program = localActions({
    mission: '二件の資料で記号を確認してください。',
    plan: {reads: 2, changes: 0, required: ['lookup']},
    tools: [
      {kind: 'read', name: 'lookup', signature: 'id:text'},
      {kind: 'change', name: 'alter', signature: 'id:text'}
    ],
    selectReadings: 'required',
    offerRead: 'feasible',
    guideReads: 'routes',
    readAnchors: 'displayed',
    limits: {calls: 5, turns: 4, changes: 0},
    autoPage: 'packed',
    async select(q) {
      const v = view(q);
      const size = (input: unknown) => Buffer.byteLength(JSON.stringify(input));
      assert(
        size(v.events) +
          (v.readHistory ? size({readHistory: v.readHistory}) : 0) +
          (v.readOptions ? size({readOptions: v.readOptions}) : 0) <=
          12600
      );
      questions.push(q);
      const reply = answers.shift();
      return typeof reply === 'string' ? reply : JSON.stringify(reply);
    },
    async invoke(call, _signal, ticket, snapshot) {
      assert(!ticket);
      assert.equal(call.name, 'lookup');
      const {id} = JSON.parse(call.argumentsJson);
      sent.push(id);
      if (id !== 'A') return {ok: true, data: '資料B ' + fact, truncated: false};
      if (chars.length <= 2000) return {ok: true, data: first, truncated: false};
      return {
        ok: true,
        truncated: true,
        data: chars.slice(0, 2000).join(''),
        page: {snapshot: snapshot!, length: chars.length}
      };
    },
    async readPage(page) {
      assert.deepEqual(page.call, action('A'));
      pages.push(page.from);
      return {...page, data: chars.slice(page.from, page.from + 2000).join('')};
    },
    ...extra
  });
  const result = await runOperations(program, new AbortController().signal);
  return {...result, sent, pages, questions};
}

test('今回見えている原文で一意の語句を選び、非表示の同名箇所を保持や出典に使いません', async () => {
  const {
    receipt: r,
    events,
    sent,
    pages,
    questions
  } = await run([next('A'), next('B', [pick(3)]), ready([pick(4)])], {readLoop: 'continuous'});
  assert.equal(r.outcome, 'observed');
  assert.deepEqual([r.turns, r.calls, r.automaticPageTurns, r.selectedReads], [4, 5, 1, 2]);
  assert.deepEqual(sent, ['A', 'B']);
  assert.deepEqual(pages, [2000, 4000, 6000]);
  assert.deepEqual(questions.map(supports), [false, true, true]);
  assert.deepEqual(
    questions.map(q => view(q).status.turns),
    [1, 3, 4]
  );
  assert(!questions[1].prompt.includes('古い記号'));
  assert(questions[1].prompt.includes(mark + fact));
  assert.deepEqual(view(questions[2]).coverage.kept, [1]);
  const start = Array.from(prefix).length;
  assert.deepEqual(events[0].selection, [{start, end: start + Array.from(mark).length}]);
  const notice = readingNotice(collectReadings(events), '符号', 2000);
  assert(notice.includes(mark + fact) && !notice.includes('古い記号'));
});
test('開始位置を指定した検索では従来どおり最初の一致を使います', async () => {
  const old = {index: 1, from: 0, find: mark};
  for (const opts of [{}, {readAnchors: undefined}]) {
    const {receipt: r, sent} = await run([next('A'), next('B', [old])], opts);
    assert.deepEqual([r.decision, sent], ['invalid', ['A']]);
  }
  const at = {...old, from: Array.from(prefix).length};
  const {receipt: r} = await run([next('A'), next('B', [at]), ready([at])]);
  assert.equal(r.outcome, 'observed');
});
test('完全な二件の原文を見てから一方は位置指定、他方は今回の表示で選択します', async () => {
  const value = '文字列の "引用" \n と 🪐';
  const {events, receipt: r} = await run(
    [next('A'), next('B'), ready([pick(3, value), {index: 2, from: 0, find: fact}])],
    {limits: {calls: 2, turns: 3, changes: 0}},
    '🐣' + value
  );
  assert.equal(r.outcome, 'observed');
  assert.deepEqual(events[0].selection, [{start: 1, end: 1 + Array.from(value).length}]);
  assert.deepEqual(events[1].selection, [{start: 4, end: 4 + Array.from(fact).length}]);
});
test('古い判断・別対象・空白・上限超過・非表示・不正な形式を含む提案はまとめて破棄します', async () => {
  for (const bad of [
    pick(2),
    pick(4),
    pick(3, mark, 2),
    pick(3, '古い記号'),
    pick(3, ' '),
    pick(3, ''),
    pick(3, '\ud800'),
    pick(3, '文'.repeat(97)),
    {...pick(3), from: 0}
  ]) {
    const {sent, receipt: r} = await run([next('A'), next('B', [pick(3), bad])]);
    assert.deepEqual([sent, r.decision, r.selectedReads], [['A'], 'invalid', undefined]);
  }
});
test('表示範囲内で重なる出現も別々に数え、あいまいな保持と重複指定を拒否します', async () => {
  for (const focus of [
    [pick(2, '🌱🌱')],
    [pick(2, mark), pick(2, mark)],
    [pick(2, mark), {index: 1, from: 0, find: mark}]
  ]) {
    const {receipt: r, sent} = await run([next('A'), next('B', focus)], {}, '🌱🌱🌱' + mark);
    assert.deepEqual([r.decision, sent], ['invalid', ['A']]);
  }
});
test('出典が未確認なら最後の判断で再試行や完了を認めません', async () => {
  for (const finish of [
    ready([pick(3)]),
    ready([pick(4, '古い記号')]),
    ready([pick(4)], [2]),
    ready([pick(4, mark, 2)]),
    ready([pick(4), pick(4)])
  ]) {
    const {receipt: r, events} = await run([next('A'), next('B', [pick(3)]), finish], {reconsiderRead: 'settled-read'});
    assert.deepEqual([r.calls, r.turns, r.decision, r.readCorrection], [5, 4, 'invalid', undefined]);
    assert(events.every(e => !e.selection));
  }
});
test('表示中の語句を指定できるのはホストが明示した読取専用の判断だけです', async () => {
  for (const extra of [{readAnchors: undefined}, {offerRead: undefined}, {selectReadings: undefined}]) {
    const first = 'selectReadings' in extra ? {...next('A'), sources: undefined} : next('A');
    const {sent, questions} = await run([first, next('B', [pick(3)])], extra);
    assert.deepEqual(sent, ['A']);
    assert(questions.every(q => !supports(q)));
  }
  const {questions, sent} = await run([next('A'), next('B', [pick(2)])], {
    invoke: async call => {
      assert.deepEqual(call, action('A'));
      return {ok: true, data: mark, truncated: true};
    }
  });
  assert.deepEqual(sent, []);
  assert(questions.every(q => !supports(q)));
});

test('同じ観測でも今回の表示から外れた語句や分離した抜粋の連結を根拠にできません', async () => {
  const look = {...next(''), outcome: 'review', actions: [], focus: [{index: 1, from: 0, find: '旧欄'}]};
  const opts = {plan: {reads: 1, changes: 0, required: []}, limits: {turns: 4, calls: 4, changes: 0}};
  for (const find of [fact, '旧欄' + fact, 'a hidden string']) {
    const {questions, events, receipt: r} = await run([next('A'), look, ready([pick(4, find)], [1])], opts);
    assert.equal(questions.length, 3);
    assert(questions[1].prompt.includes(fact));
    assert(!questions[2].prompt.includes(fact));
    assert.deepEqual(view(questions[2]).coverage.seen, [1]);
    assert(supports(questions[2]));
    assert.deepEqual([r.turns, r.calls, r.decision, events[0].selection], [4, 4, 'invalid', undefined]);
  }
  const two = {...look, focus: [...look.focus, {index: 1, from: Array.from(prefix).length, find: fact}]};
  const {questions, receipt: r} = await run([next('A'), two, ready([pick(4)], [1])], opts);
  const windows = view(questions[2]).events[0].windows;
  assert.equal(windows.length, 2);
  assert(windows[0].end < windows[1].start);
  assert(windows.every((w: {data: string}) => w.data.includes(mark)));
  assert.deepEqual([r.decision, r.selectedReads], ['invalid', undefined]);
});
test('一つの位置を二つの窓で見ても別の一致とは数えません', async () => {
  const review = {
    ...next(''),
    outcome: 'review',
    actions: [],
    focus: [
      {index: 1, from: 0, find: fact},
      {index: 1, from: Array.from(prefix).length, find: mark}
    ]
  };
  const {
    questions,
    events,
    receipt: r
  } = await run([next('A'), review, ready([pick(4, fact)], [1])], {plan: {reads: 1, changes: 0, required: []}});
  const windows = view(questions[2]).events[0].windows;
  assert.equal(windows.length, 2);
  assert(windows.every((w: {data: string}) => w.data.includes(fact)));
  assert.deepEqual([r.outcome, r.selectedReads], ['observed', 1]);
  assert.equal(events[0].selection?.[0].start, Array.from(prefix + mark).length);
});
test('追加条件を保った訂正では新しい読取だけを実行し、再度の不一致では終了します', async () => {
  const lost = {...next('DISCARDED', [pick(2, '違う言葉')]), extension: [{reads: 1, required: []}]};
  const opts = {
    reconsiderRead: 'settled-read' as const,
    limits: {turns: 4, calls: 2, changes: 0},
    plan: {reads: 1, changes: 0, required: ['lookup']}
  };
  for (const recover of [true, false]) {
    const {
      questions,
      receipt: r,
      sent,
      events
    } = await run([next('A'), lost, next('B', [pick(3, recover ? mark : '誤引用')]), ready([pick(4)])], opts, mark);
    assert.deepEqual([r.readCorrection, r.requiredReads, r.revisions], ['focus', 2, 1]);
    assert.deepEqual([r.turns, r.calls, r.outcome], recover ? [4, 2, 'observed'] : [3, 1, 'blocked']);
    assert.deepEqual(sent, recover ? ['A', 'B'] : ['A']);
    assert.equal(view(questions[2]).status.extensionKept, true);
    assert.doesNotMatch(JSON.stringify({questions, r, events}), /DISCARDED|違う言葉|誤引用/);
  }
});
test('表示内の指定を再表示や変更の許可として使えません', async () => {
  for (const proposal of [
    {...next('', [pick(2)]), actions: [], outcome: 'review'},
    {...next('', [pick(2)]), actions: [], outcome: 'more'},
    {...next('', [pick(2)]), actions: [], outcome: 'blocked'},
    {...next('', [pick(2)]), actions: [{...action('B'), name: 'alter'}]},
    {...next('', [pick(2)]), actions: [{...action('B'), name: 'unavailable'}]}
  ]) {
    const {sent, receipt: r} = await run([next('A'), proposal], {limits: {turns: 5, calls: 5, changes: 1}}, mark);
    assert.deepEqual(sent, ['A']);
    assert.equal(r.changes, 0);
    assert.notEqual(r.outcome, 'observed');
  }
});
test('同じ文言が別の観測にあっても対象を取り違えず、その場で両方の範囲を確認します', async () => {
  const first = '🐢' + fact;
  const {events, receipt: r} = await run(
    [next('A'), next('B'), ready([pick(3, fact), pick(3, fact, 2)])],
    {limits: {turns: 3, calls: 2, changes: 0}},
    first
  );
  assert.deepEqual([r.outcome, r.selectedReads], ['observed', 2]);
  assert.deepEqual(
    events.map(e => e.selection?.[0].start),
    [1, 4]
  );
});

test('変更を含む計画では取得後も表示内の指定を提供しません', async () => {
  const start = {...next('A'), sources: undefined, inspection: []};
  const stop = {...next(''), sources: undefined, actions: [], inspection: [], outcome: 'blocked'};
  const {
    questions,
    receipt: r,
    sent
  } = await run(
    [start, stop],
    {
      plan: {reads: 1, changes: 1, required: ['lookup', 'alter']},
      limits: {calls: 6, turns: 5, changes: 1},
      writer: {
        principal: 'user',
        approve() {
          assert.fail('変更承認は不要です');
        },
        lookup() {
          assert.fail('実行記録は不要です');
        }
      }
    },
    mark
  );
  assert.deepEqual(sent, ['A']);
  assert.deepEqual([r.turns, r.changes, questions.length], [2, 0, 2]);
  assert(questions[1].prompt.includes(mark));
  assert(questions.every(q => !supports(q)));
});

test('判断番号や観測番号を重複や数値の丸めで書き換えた指定を受け付けません', async () => {
  const request = JSON.stringify(next('B', [pick(2)]));
  const config = {limits: {calls: 2, changes: 0, turns: 3}};
  for (const tampered of [
    request.replace('"turn":2', '"turn":1,"tu\\u0072n":2'),
    request.replace('"turn":2', '"turn":2.0000000000000001'),
    request.replace('"index":1', '"index":2,"index":1'),
    request.replace('"find":', '"find":"無効","find":')
  ]) {
    assert.notEqual(tampered, request);
    const {sent, receipt: r} = await run([next('A'), tampered, ready([pick(3)])], config, mark);
    assert.deepEqual([sent, r.turns, r.decision], [['A'], 2, 'invalid']);
  }
  const exact = request.replace('"turn":2', '"turn":2e0');
  const first = '欄内の "turn": 1 ' + mark;
  const {receipt: r} = await run([next('A'), exact, ready([pick(3)])], config, first);
  assert.equal(r.outcome, 'observed');
  const duplicate = JSON.stringify(ready([pick(3)])).replace('"sources":', '"sources":[2],"sources":');
  const last = await run([next('A'), exact, duplicate], config, first);
  assert.equal(last.receipt.decision, 'invalid');
  assert(!last.events.some(e => e.selection));
});
