import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {collectReadings} from '../../src/tools/operations/readings.ts';

const entry = (name: string, readPurpose?: string) => ({kind: 'read' as const, name, signature: 'id', readPurpose});
const tools = [entry('first', '直前の値'), entry('second', '現在の値')];
const plan = {reads: 1, changes: 0, required: []};
const read = (name: string) => ({name, argumentsJson: '{"id":"X"}'});
const stop = JSON.stringify({outcome: 'blocked', actions: [], plan});
const ready = JSON.stringify({outcome: 'ready', focus: [], sources: [1]});
const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

async function steps(
  menu: LocalActions['tools'],
  mode: 'select' | 'cut' | 'failed' | 'full' | 'spoof' | 'pause' = 'pause',
  options: Partial<LocalActions> = {}
) {
  const views: string[] = [],
    calls: string[] = [];
  const program = localActions({
    mission: 'X の現在の値を確認します。',
    opening: 'compact',
    selectReadings: 'required',
    guideReads: 'pending',
    tools: menu,
    limits: {calls: mode === 'select' ? 1 : 3, turns: mode === 'select' ? 2 : 4, changes: 0},
    async invoke(call, _signal, ticket) {
      assert(!ticket);
      calls.push(call.name);
      if (call.name === 'first' && mode === 'failed') return {ok: false, failure: 'execution'};
      return {
        ok: true,
        data: call.name === 'first' ? 'X 旧' : 'X 新',
        truncated: call.name === 'first' && (mode === 'cut' || mode === 'spoof')
      };
    },
    async select({prompt}) {
      views.push(prompt);
      const v = JSON.parse(prompt.split('\n').at(-1)!);
      assert(size(v.tools) + (v.readbacks ? size(v.readbacks) : 0) <= 18000);
      if (!v.events.length) {
        if (mode === 'pause') return stop;
        const name = mode === 'select' ? v.tools.find((t: string[]) => t[3] === '現在の値')?.[1] : 'first';
        return name ? JSON.stringify({plan, outcome: 'next', actions: [read(name)]}) : stop;
      }
      if (mode === 'select' || v.events.length === 2)
        return mode === 'select'
          ? ready
          : JSON.stringify({outcome: 'ready', sources: [2], actions: [], extension: [], focus: []});
      if (mode === 'spoof')
        return JSON.stringify({outcome: 'ready', sources: [1], actions: [], extension: [], focus: []});
      if (mode === 'full' || !v.tools.find((t: string[]) => t[3] === '現在の値')) return;
      return JSON.stringify({outcome: 'next', actions: [read('second')], focus: [], extension: [], sources: []});
    },
    ...options
  });
  const result = await runOperations(program, new AbortController().signal);
  return {...result, views: views.map(p => JSON.parse(p.split('\n').at(-1)!)), calls, program};
}

test('同じ引数を持つ機能を初回に用途で選び、実際に確認した原文だけを渡します', async () => {
  const {receipt: r, events, calls, views, program} = await steps(tools, 'select');
  assert.deepEqual([r.outcome, r.turns, r.calls, r.selectedReads], ['observed', 2, 1, 1]);
  assert.deepEqual(calls, ['second']);
  assert.deepEqual(views[0].tools, [
    ['read', 'first', 'id', '直前の値'],
    ['read', 'second', 'id', '現在の値']
  ]);
  assert.deepEqual(program.tools, [
    {name: 'first', kind: 'read'},
    {name: 'second', kind: 'read'}
  ]);
  assert.deepEqual(views[1].tools, []);
  assert(!JSON.stringify(collectReadings(events)).includes('現在の値'));
  assert.equal(events[0].result.ok && events[0].result.data, 'X 新');
});
test('続きが取れない読取と失敗の直後に別の取得方法を選べます', async () => {
  for (const mode of ['cut', 'failed'] as const) {
    const {receipt: r, calls, views} = await steps(tools, mode);
    assert.deepEqual([r.outcome, r.calls, r.selectedReads], ['observed', 2, 1], mode);
    assert.deepEqual(calls, ['first', 'second']);
    assert.equal(views[1].tools[1][3], '現在の値');
    assert.equal(views[2].tools[1].length, 3);
  }
  const {views} = await steps(tools, 'full');
  assert.equal(views[1].tools[1].length, 3);
});
test('説明の文言だけでは権限も根拠も得られません', async () => {
  const {
    receipt: r,
    calls,
    views
  } = await steps(
    [
      ...tools,
      {...entry('erase', '変更できます'), kind: 'change'},
      {...entry('manual', '書き換えます'), kind: 'describe'}
    ],
    'spoof'
  );
  assert.equal(r.outcome, 'blocked');
  assert.deepEqual(calls, ['first']);
  assert.equal(views[0].canWrite, false);
  assert.deepEqual(views[0].tools.slice(2), [
    ['change', 'erase', 'id'],
    ['describe', 'manual', 'id']
  ]);
  assert.deepEqual(
    views[1].tools.map((t: string[]) => t[1]),
    ['first', 'second', 'manual']
  );
});
test('省略、空白、不正な文字、長すぎる説明は表示せず、他の機能名と引数を維持します', async () => {
  const bad = [undefined, ' ', '\u202E混在', '無効\uD800', '\n区切り', '\u0085', '\u2028', '🔹'.repeat(129)];
  const {views} = await steps([...bad.map((v, i) => entry('x' + i, v)), entry('valid', '🔹'.repeat(128))]);
  assert.deepEqual(
    views[0].tools.slice(0, -1),
    bad.map((_, i) => ['read', 'x' + i, 'id'])
  );
  assert.equal(views[0].tools.at(-1)[3], '🔹'.repeat(128));
});
test('元の一覧と確認経路が入る限り一部の用途だけを優遇せず、追加分の枠を守ります', async () => {
  const base = Array.from({length: 9}, (_, i) => entry('read' + i, '"'.repeat(230)));
  for (const menu of [base, [{...tools[0], signature: 'x'.repeat(17940)}, tools[1]]]) {
    const {views} = await steps(menu);
    assert.deepEqual(
      views[0].tools,
      menu.map(t => ['read', t.name, t.signature])
    );
  }
  await assert.rejects(steps([{...tools[0], signature: 'x'.repeat(18000)}]), /機能一覧/);
});
test('確認経路の表示枠と同じ一覧で見積もり、用途が収まらないときは経路を優先します', async () => {
  const route = {change: 'update', reads: ['second']};
  const menu = [...tools, {...entry('update'), kind: 'change' as const}];
  const base = menu.map(t => [t.kind, t.name, t.signature]);
  const diff = 18000 - size(base) - size([{changes: ['update'], reads: ['second']}]);
  menu[2] = {...menu[2], signature: '-'.repeat(diff + 2)};
  const {views} = await steps(menu, 'pause', {
    limits: {calls: 6, turns: 4, changes: 1},
    writer: {principal: 'app', readbacks: [route], lookup: () => undefined, approve: () => undefined}
  });
  assert.deepEqual(views[0].readbacks, [{changes: ['update'], reads: ['second']}]);
  assert.equal(size(views[0].tools) + size(views[0].readbacks), 18000);
  assert(views[0].tools.every((t: string[]) => t.length === 3));
});

test('用途があっても自動で操作を発行せず、最初の判断での中止を尊重します', async () => {
  const {calls, receipt: r} = await steps([entry('first', '値を確認します'), entry('second', '変更もできます')]);
  assert.equal(r.outcome, 'blocked');
  assert.deepEqual(calls, []);
  assert.equal(r.turns, 1);
});
