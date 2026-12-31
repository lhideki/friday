import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type ActionQuestion, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {collectReadings, readingNotice} from '../../src/tools/operations/readings.ts';

const action = (id: number, name = 'lookup') => ({name, argumentsJson: JSON.stringify({id})});
const next = (...ids: number[]) =>
  JSON.stringify({outcome: 'next', actions: ids.map(id => action(id)), extension: [], focus: [], sources: []});
const quote = (index: number, find: string) => ({index, find});
const call = (turn: number, sources = [1], quotes: ReturnType<typeof quote>[] = []) => ({
  name: 'select_sources',
  arguments: JSON.stringify({turn, sources, quotes})
});
const tools: LocalActions['tools'] = [
  {name: 'lookup', kind: 'read', signature: 'id:integer'},
  {name: 'confirm', kind: 'read', signature: 'id:integer'},
  {name: 'edit', kind: 'change', signature: 'id:integer'}
];
const stop = JSON.stringify({outcome: 'blocked', actions: [], extension: [], focus: [], sources: []});
const submit = (q: ActionQuestion) => q.readHandoff?.encode([call(q.readHandoff.turn)]);
const view = (q: ActionQuestion) => JSON.parse(q.prompt.split('\n').at(-1)!);
const secret = '模擬資料の値🚲';
async function play(
  decisions: (string | ((q: ActionQuestion) => string | undefined))[],
  options: Partial<LocalActions> = {}
) {
  const sent: number[] = [],
    questions: ActionQuestion[] = [];
  const program = localActions({
    mission: '資料の記録を出典とともに回答してください。',
    tools,
    plan: {reads: 1, changes: 0, required: ['lookup']},
    limits: {calls: 5, turns: 4, changes: 0},
    selectReadings: 'required',
    offerRead: 'feasible',
    readHandoff: 'function',
    readAnchors: 'displayed',
    guideReads: 'routes',
    async select(q) {
      questions.push(q);
      const choice = decisions.shift();
      return typeof choice === 'function' ? choice(q) : choice;
    },
    async invoke(operation, _signal, ticket) {
      assert(!ticket);
      assert.notEqual(operation.name, 'edit');
      const id = JSON.parse(operation.argumentsJson).id;
      sent.push(id);
      if (id === 4) return {ok: false};
      return {ok: true, truncated: id === 3, data: id === 5 ? ' ' : secret + id};
    },
    ...options
  });
  return {...(await runOperations(program, new AbortController().signal)), sent, questions};
}
test('読取関数では操作を提案し、完結した資料を別の一件の関数で回答担当へ渡します', async () => {
  const {
    questions,
    sent,
    receipt: r,
    events
  } = await play(
    [
      q =>
        q.readFunctions?.encode([
          {name: 'lookup', arguments: '{"id":1}'},
          {name: 'lookup', arguments: '{"id":2}'}
        ]),
      q => q.readHandoff?.encode([call(2, [2, 1])])
    ],
    {readInterface: 'functions', plan: {reads: 2, changes: 0, required: ['lookup']}}
  );
  assert.deepEqual(sent, [1, 2]);
  assert.equal(questions[0].readHandoff, undefined);
  const q = questions[1],
    h = q.readHandoff!;
  assert(h);
  assert.equal(h.tool.name, 'select_sources');
  assert.equal(h.tool.type, 'function');
  assert.equal(h.tool.strict, true);
  assert.deepEqual(h.whole, [1, 2]);
  assert.deepEqual(h.quotable, [1, 2]);
  assert.equal(h.turn, 2);
  assert(!JSON.stringify(h).includes(secret));
  assert(h.bytes > 0 && h.bytes + q.readFunctions!.bytes <= 18000);
  assert.deepEqual([r.outcome, r.selectedReads, r.turns, r.calls, r.changes], ['observed', 2, 2, 2, 0]);
  const packet = readingNotice(collectReadings(events), '', 3000)!;
  for (const n of sent) assert(packet.includes(secret + n));
  assert(!JSON.stringify(r).includes(secret));
});
test('最後の一判断だけが残っていても取得済みの出典を選べます', async () => {
  const {receipt: r, sent, questions} = await play([next(1), submit], {limits: {calls: 1, turns: 2, changes: 0}});
  assert.deepEqual([r.turns, r.calls, r.outcome, r.selectedReads], [2, 1, 'observed', 1]);
  assert.equal(questions[1].readFunctions, undefined);
  assert.deepEqual(sent, [1]);
});
test('見込みが残っていても必須条件の充足後だけ出典の引渡しを提示します', async () => {
  const first = {
    outcome: 'next',
    actions: [action(1)],
    plan: {reads: 2, changes: 0, fixedLookups: ['lookup', 'confirm'], changeTools: []},
    estimate: {extraReads: 2, possibleReads: []}
  };
  const extra = {...JSON.parse(next(2)), actions: [action(2, 'confirm')]};
  const {questions, receipt: r} = await play([JSON.stringify(first), JSON.stringify(extra), submit], {
    plan: undefined,
    opening: 'routed',
    readForecast: 'separate'
  });
  assert.deepEqual(
    questions.map(q => !!q.readHandoff),
    [false, false, true]
  );
  assert.equal(view(questions[2]).workEstimate.totalReads, 4);
  assert.deepEqual([r.requiredReads, r.reads, r.outcome], [2, 2, 'observed']);
});
test('追加要件の合意後は、その完了まで引渡しを閉じます', async () => {
  const extra = {...JSON.parse(next(2)), extension: [{reads: 2, required: ['confirm']}]};
  const rest = {...JSON.parse(next(1)), actions: [action(2, 'confirm')]};
  const {questions, receipt: r} = await play([next(1), JSON.stringify(extra), JSON.stringify(rest), submit]);
  assert.deepEqual(
    questions.map(q => !!q.readHandoff),
    [false, true, false, true]
  );
  assert.deepEqual([r.requiredReads, r.reads, r.revisions, r.outcome], [3, 3, 1, 'observed']);
});
test('ホストが有効にした根拠必須の読取だけで提示し、既存関数とは衝突させません', async () => {
  for (const opts of [
    {readHandoff: undefined},
    {offerRead: undefined},
    {selectReadings: undefined},
    {tools: [...tools, {kind: 'read' as const, name: 'select_sources', signature: ''}]}
  ]) {
    const first = JSON.parse(next(1));
    if ('selectReadings' in opts) delete first.sources;
    const {questions} = await play([JSON.stringify(first), stop], opts);
    assert.equal(questions.length, 2);
    assert(questions.every(q => !q.readHandoff));
  }
});
test('途中取得、空白、失敗、未使用の必須手段は引渡しを開始しません', async () => {
  for (const id of [3, 4, 5, 1]) {
    const {questions, receipt: r} = await play([next(id), submit], {
      plan: {reads: 1, changes: 0, required: [id === 1 ? 'confirm' : 'lookup']}
    });
    assert.equal(questions.length, 2);
    assert(!questions[1].readHandoff);
    assert.notEqual(r.outcome, 'observed');
  }
});
test('他の完全な観測があっても途中取得や未表示の番号を出典にできません', async () => {
  for (const id of [3, 4, 5]) {
    const {questions, receipt: r, events} = await play([next(1, id), q => q.readHandoff?.encode([call(2, [1, 2])])]);
    assert.deepEqual(questions[1].readHandoff!.whole, [1]);
    assert.deepEqual(questions[1].readHandoff!.quotable, [1]);
    assert.notEqual(r.outcome, 'observed');
    assert(events.every(e => !e.selection));
  }
});
test('出典だけの提案に操作、下書き、丸め、重複、別の判断を混ぜられません', async () => {
  const args = call(2).arguments;
  const invalid = [
    [],
    [call(2), call(2)],
    [call(2), {name: 'edit', arguments: '{}'}],
    [{...call(2), name: 'lookup'}],
    [call(2, [])],
    [call(2, [1, 1])],
    [call(1)],
    [call(3)],
    [call(2, [2])],
    [call(2, [1], [quote(2, secret)])],
    [call(2, [1], [quote(1, ' ')])],
    [call(2, [1], [quote(1, '\ud800')])],
    [call(2, [1], [quote(1, 'A'.repeat(97))])],
    [call(2, [1], Array(4).fill(quote(1, secret)))],
    [{...call(2), more: true}],
    ...[
      '{',
      ' '.repeat(24001) + args,
      args.replace('"turn":2', '"turn":1,"turn":2'),
      args.replace('[1]', '[1.00000000000000001]'),
      args.replace('2,', '2,"answer":"draft",'),
      args.replace('2,', '2,"actions":[],')
    ].map(value => [{...call(2), arguments: value}])
  ];
  const checked: number[] = [];
  const {receipt: r, sent} = await play([
    next(1),
    q => {
      for (const group of invalid) {
        assert.equal(q.readHandoff!.encode(group), undefined);
        checked.push(1);
      }
      return submit(q);
    }
  ]);
  assert.equal(checked.length, invalid.length);
  assert.deepEqual(sent, [1]);
  assert.equal(r.outcome, 'observed');
});
test('選択に使えるのは当該判断の間だけで、公開した一覧を変えても権限は増えません', async () => {
  const checked: number[] = [];
  let first: ActionQuestion | undefined;
  const {receipt: r} = await play([
    next(1),
    q => {
      first = q;
      q.readHandoff!.whole.push(2);
      q.readHandoff!.quotable.push(2);
      assert.equal(q.readHandoff!.encode([call(2, [2])]), undefined);
      checked.push(1);
      return next(2);
    },
    q => {
      assert.equal(first!.readHandoff!.encode([call(2)]), undefined);
      assert.equal(q.readHandoff!.encode([call(2)]), undefined);
      checked.push(1);
      return submit(q);
    }
  ]);
  assert.equal(checked.length, 2);
  assert.equal(r.outcome, 'observed');
  assert.equal(submit(first!), undefined);
});
test('現在の原文に一意な引用だけを既存の範囲検査へ渡します', async () => {
  const first = '別欄🍋' + secret + '🔖' + secret;
  const pick = (find: string) => (q: ActionQuestion) => q.readHandoff?.encode([call(2, [1], [quote(1, find)])]);
  const run = (word: string, extra: Partial<LocalActions> = {}) =>
    play([next(1), pick(word)], {
      invoke: async () => ({ok: true, truncated: false, data: first}),
      ...extra
    });
  const good = await run('🔖' + secret);
  assert.equal(good.receipt.outcome, 'observed');
  const end = Array.from(first).length;
  assert.deepEqual(good.events[0].selection, [{start: end - Array.from('🔖' + secret).length, end}]);
  for (const p of [await run(secret), await run('未表示'), await run('🔖' + secret, {readAnchors: undefined})]) {
    assert.notEqual(p.receipt.outcome, 'observed');
    assert(!p.events[0].selection);
  }
});
test('長い原文では表示された正確な引用を選び、同じ入力の未表示箇所を退けます', async () => {
  const data = '資料の記録 ' + secret + '出典' + '文'.repeat(6130) + '末尾の情報';
  const get = () => ({ok: true as const, truncated: false, data});
  const options = {invoke: async () => get()};
  const good = await play([next(1), q => q.readHandoff?.encode([call(2, [1], [quote(1, secret)])])], options);
  const h = good.questions[1].readHandoff!;
  assert.deepEqual(h.whole, []);
  assert.deepEqual(h.quotable, [1]);
  assert(good.questions[1].prompt.includes(secret));
  assert(!good.questions[1].prompt.includes('末尾の情報'));
  assert.equal(good.receipt.outcome, 'observed');
  const notice = readingNotice(collectReadings(good.events), '', 1800)!;
  assert(notice.includes(secret) && !notice.includes('末尾の情報'));
  for (const calls of [[call(2)], [call(2, [1], [quote(1, '末尾の情報')])]]) {
    const res = await play([next(1), q => q.readHandoff?.encode(calls)], options);
    assert.notEqual(res.receipt.outcome, 'observed');
    assert(!res.events[0].selection);
  }
});
test('以前の全文が今回省略されていれば番号だけでは選べません', async () => {
  const {questions, receipt, events} = await play([next(1), next(2), q => q.readHandoff?.encode([call(3, [1])])], {
    async invoke(operation) {
      const id = JSON.parse(operation.argumentsJson).id;
      return {ok: true, truncated: false, data: '証拠' + id + '文'.repeat(3000)};
    }
  });
  assert.deepEqual(questions[1].readHandoff!.whole, [1]);
  assert.deepEqual(questions[2].readHandoff!.whole, [2]);
  assert(view(questions[2]).coverage.whole.includes(1));
  assert(view(questions[2]).events[0].omitted);
  assert.notEqual(receipt.outcome, 'observed');
  assert(events.every(e => !e.selection));
});
test('一覧の残り枠に収まらないときは元の応答形式だけで選択します', async () => {
  const wide = [...tools, {name: 'large', kind: 'read' as const, signature: 'x'.repeat(17300)}];
  const legacy = JSON.stringify({outcome: 'ready', actions: [], extension: [], sources: [1], focus: []});
  const {questions, receipt: r} = await play([next(1), legacy], {tools: wide});
  assert(Buffer.byteLength(JSON.stringify(view(questions[1]).tools)) > 17000);
  assert(!questions[1].readHandoff);
  assert.deepEqual([r.outcome, r.calls, r.turns], ['observed', 1, 2]);
});
test('許可済みの続きが結合されてから、判断回を進めて出典を選びます', async () => {
  const data = '資料'.repeat(1000) + secret;
  const {
    questions,
    receipt: r,
    sent,
    events
  } = await play([next(1), submit], {
    autoPage: 'packed',
    async invoke(_call, _signal, _ticket, snapshot) {
      return {
        ok: true,
        truncated: true,
        data: data.slice(0, 2000),
        page: {length: Array.from(data).length, snapshot: snapshot!}
      };
    },
    async readPage(page) {
      assert.equal(page.from, 2000);
      return {...page, data: secret};
    }
  });
  assert.deepEqual(sent, []);
  assert.deepEqual(
    questions.map(q => q.readHandoff?.turn),
    [undefined, 3]
  );
  assert.deepEqual([r.turns, r.calls, r.pageCalls, r.selectedReads], [3, 2, 1, 1]);
  assert.equal(events[0].selection?.[0].end, Array.from(data).length);
});
test('選択処理が例外を返した場合も、その判断の変換器は失効します', async () => {
  const history: ActionQuestion[] = [];
  await assert.rejects(
    play([
      next(1),
      q => {
        history.push(q);
        throw Error('停止');
      }
    ]),
    /停止/
  );
  assert(history[0].readHandoff);
  assert.equal(submit(history[0]), undefined);
});

test('中断後に届いた選択は失効し、出典の検査に使えません', async () => {
  const abort = new AbortController();
  const history: ActionQuestion[] = [];
  const program = localActions({
    mission: '記録を確認してください。',
    plan: {reads: 1, changes: 0, required: ['lookup']},
    tools,
    limits: {calls: 2, turns: 2, changes: 0},
    selectReadings: 'required',
    offerRead: 'feasible',
    readHandoff: 'function',
    async invoke() {
      return {ok: true, truncated: false, data: secret};
    },
    async select(q) {
      if (!history.length) {
        history.push(q);
        return next(1);
      }
      history.push(q);
      abort.abort();
      assert(q.readHandoff);
      assert.equal(submit(q), undefined);
      return stop;
    }
  });
  await assert.rejects(runOperations(program, abort.signal), {name: 'AbortError'});
  assert.equal(history.length, 2);
});
