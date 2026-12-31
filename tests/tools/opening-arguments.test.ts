import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions} from '../../src/agents/local-actions.ts';
import {readMenu, type LocalTool} from '../../src/agents/read-menu.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {collectReadings} from '../../src/tools/operations/readings.ts';

const entry = (name: string, readInputs?: string): LocalTool => ({
  name,
  kind: 'read',
  signature: 'key:string',
  readPurpose: '状態の取得',
  readHelp: '後続でのみ使用する説明',
  readInputs
});
const routes = [entry('byNumber', 'key は管理番号'), entry('byCode', 'key は表示記号')];
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const plan = {reads: 1, changes: 0, required: []};
async function exercise(tools: LocalTool[], extra: Partial<LocalActions> = {}) {
  const choices: string[] = [],
    calls: string[] = [];
  const program = localActions({
    mission: '表示記号 X の状態を確認してください。',
    limits: {calls: 1, turns: 2, changes: 0},
    tools,
    selectReadings: 'required',
    opening: 'compact',
    async select({prompt}) {
      choices.push(prompt);
      const view = JSON.parse(prompt.split('\n').at(-1)!);
      if (view.events.length) return JSON.stringify({outcome: 'ready', sources: [1], focus: []});
      const name = view.tools.find((row: string[]) => row[4] === 'key は表示記号')?.[1];
      return name
        ? JSON.stringify({outcome: 'next', plan, actions: [{name, argumentsJson: '{"key":"X"}'}]})
        : JSON.stringify({outcome: 'blocked', plan, actions: []});
    },
    async invoke(op, _signal, ticket) {
      assert(!ticket);
      calls.push(op.name);
      return {ok: true, data: 'X は有効', truncated: false};
    },
    ...extra
  });
  const {receipt, events} = await runOperations(program, new AbortController().signal);
  const first = choices[0];
  return {
    receipt,
    calls,
    choices,
    menu: JSON.parse(first.split('\n').at(-1)!).tools,
    readings: JSON.stringify(collectReadings(events)),
    program
  };
}

test('同じ型と用途の読取を必須引数の意味で選び、説明を根拠に含めません', async () => {
  for (const tools of [routes, [...routes].reverse()]) {
    const {receipt, calls, choices, readings, program} = await exercise(tools);
    assert.deepEqual([receipt.outcome, receipt.calls, receipt.turns, receipt.selectedReads], ['observed', 1, 2, 1]);
    assert.deepEqual(calls, ['byCode']);
    assert.match(choices[0], /必須引数/);
    assert.doesNotMatch(choices[0], /後続でのみ/);
    assert.doesNotMatch(choices[1], /key は管理番号|key は表示記号|必須引数/);
    assert.match(readings, /X は有効/);
    assert.doesNotMatch(readings + JSON.stringify(program.tools), /表示記号|管理番号|readInputs/);
  }
});

test('明示した読取の説明だけを候補に加え、権限も利用条件も変えません', async () => {
  const hidden = 'key は表示記号';
  const plain = entry('plain');
  const menu: LocalTool[] = [
    plain,
    {...entry('other', hidden), readPurpose: undefined},
    {...entry('describe', hidden), kind: 'describe'},
    {...entry('act', hidden), kind: 'change'}
  ];
  const result = await exercise(menu);
  assert.equal(result.receipt.outcome, 'blocked');
  assert.deepEqual(result.calls, []);
  assert.doesNotMatch(result.choices[0], /key は表示記号|後続でのみ|必須引数/);
  assert.deepEqual(
    result.menu.map((r: string[]) => r.length),
    [4, 3, 3, 3]
  );
  const fixed = await exercise(routes, {plan, guideReads: 'pending'});
  assert.doesNotMatch(fixed.choices[0], /key は表示記号|key は管理番号/);
});

test('空の説明、複数行、制御文字、不正な Unicode と大きすぎる引数説明を渡しません', async () => {
  const strings = [' ', '行\n続き', '\u2067未知', '\udfff', '\u0000', '字'.repeat(171)];
  const {menu} = await exercise([...strings.map((s, i) => entry('bad' + i, s)), entry('edge', 'a'.repeat(512))]);
  assert.deepEqual(
    menu.map((r: string[]) => r.length),
    [4, 4, 4, 4, 4, 4, 5]
  );
});

test('引数の一覧が残り1バイトでも超えたら用途を保持し、順番で説明を優先しません', () => {
  for (const tools of [routes, [...routes].reverse()]) {
    const plain = tools.map(t => [t.kind, t.name, t.signature]);
    const wanted = tools.map((t, i) => [...plain[i], t.readPurpose!, t.readInputs!]);
    const cost = size(wanted) - size(plain);
    assert.deepEqual(readMenu(tools, plain, cost)?.opening, wanted);
    const limited = readMenu(tools, plain, cost - 1);
    assert.equal(limited?.opening, undefined);
    assert.deepEqual(
      limited?.all,
      wanted.map(r => r.slice(0, -1))
    );
    assert.equal(readMenu(tools, plain, 0), undefined);
  }
});

test('欄全体が空いていても用途との合計を制限し、後続の復旧説明と混ぜません', () => {
  const tools = Array.from({length: 8}, (_, i) => ({...entry('r' + i, 'x'.repeat(512)), readGroup: 'common'}));
  const plain = tools.map(t => [t.kind, t.name, t.signature]);
  const view = readMenu(tools, plain, 18000);
  assert.equal(view?.opening, undefined);
  assert.deepEqual(
    view?.all.map(r => r.length),
    Array(8).fill(4)
  );
  assert.equal(view?.alternatives(['r0'])?.[1][4], tools[1].readHelp);
});
