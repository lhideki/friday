import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions} from '../../src/agents/local-actions.ts';
import {readMenu} from '../../src/agents/read-menu.ts';
import {runOperations} from '../../src/tools/operations/session.ts';

const group = 'opaque-group';
const help = '対象の記号を角括弧で囲みます。';
const alternative = {
  name: 'detail',
  kind: 'read' as const,
  signature: 'key',
  readGroup: group,
  readPurpose: '詳細の読取',
  readHelp: help
};
const tools = [
  {name: 'overview', kind: 'read' as const, signature: '', readGroup: group, readPurpose: '一覧'},
  alternative,
  {...alternative, name: 'remove', kind: 'change' as const, readHelp: '変更用の説明'},
  {...alternative, name: 'manual', kind: 'describe' as const, readHelp: '説明用の説明'},
  {...alternative, name: 'other', readGroup: 'unrelated', readHelp: '別の資料の説明'}
];
type Scenario = 'partial' | 'failure' | 'argument' | 'no_reason' | 'complete' | 'incomplete' | 'denied' | 'last';
async function run(mode: Scenario, overrides: Partial<LocalActions> = {}, afterOpen?: () => void) {
  const prompts: string[] = [],
    calls: string[] = [];
  const result = await runOperations(
    localActions({
      mission: '項目Dの原文を確認してください。',
      tools,
      guideReads: 'pending',
      selectReadings: 'required',
      opening: 'compact',
      limits: {calls: 2, turns: mode === 'last' ? 2 : 3, changes: 0},
      async invoke(call, _signal, ticket) {
        assert(!ticket);
        calls.push(call.name);
        if (call.name === 'overview') {
          if (mode === 'no_reason') return {ok: false};
          if (mode === 'failure' || mode === 'argument')
            return {ok: false, failure: mode === 'failure' ? 'execution' : 'arguments'};
          return {ok: true, data: '先頭の項目', truncated: mode !== 'complete'};
        }
        assert.equal(call.name, 'detail');
        assert.deepEqual(JSON.parse(call.argumentsJson), {key: '[D]'});
        return {ok: true, truncated: mode === 'incomplete', data: '項目D'};
      },
      async select({prompt, format}) {
        prompts.push(prompt);
        const x = JSON.parse(prompt.split('\n').at(-1)!);
        const send = (outcome: string, fields: Record<string, unknown> = {}) => {
          const required = format.json_schema.schema.required as string[];
          const blank = Object.fromEntries(
            required.map(k => [k, k === 'plan' ? {reads: 1, changes: 0, required: []} : []])
          );
          return JSON.stringify({...blank, outcome, ...fields});
        };
        const next = (name: string, argumentsJson: string) => send('next', {actions: [{name, argumentsJson}]});
        assert(!prompt.includes(group));
        for (const text of ['別の資料の説明', '変更用の説明', '説明用の説明']) assert(!prompt.includes(text));
        assert(Buffer.byteLength(JSON.stringify(x.tools)) <= 18000);
        if (!x.events.length) {
          afterOpen?.();
          return next('overview', '{}');
        }
        if (x.events.length === 1) {
          const detail = x.tools.find((entry: string[]) => entry[1] === 'detail');
          if (detail?.[4] === help) return mode === 'denied' ? next('remove', '{}') : next('detail', '{"key":"[D]"}');
          return send('blocked');
        }
        return send('ready', {sources: [2]});
      },
      ...overrides
    }),
    new AbortController().signal
  );
  return {...result, calls, prompts, views: prompts.map(p => JSON.parse(p.split('\n').at(-1)!))};
}
test('許可された同じグループの別の読取で、失敗や途中切れから根拠の確認に進めます', async () => {
  for (const mode of ['partial', 'argument', 'failure'] as const) {
    const {calls, views, receipt: r} = await run(mode);
    assert.deepEqual([r.outcome, r.calls, r.turns, r.selectedReads], ['observed', 2, 3, 1], mode);
    assert.deepEqual(calls, ['overview', 'detail']);
    assert.equal(views[0].tools[1].length, 4);
    assert.deepEqual(views[1].tools[1], ['read', 'detail', 'key', '詳細の読取', help]);
    assert.equal(views[1].tools[0].length, 4);
    assert.deepEqual(views[2].tools, []);
  }
});
test('説明内の操作を許可せず、未完了の再取得も根拠にできません', async () => {
  for (const mode of ['incomplete', 'denied'] as const) {
    const {receipt: r, calls} = await run(mode);
    assert.equal(r.outcome, mode === 'incomplete' ? 'infeasible' : 'denied', mode);
    assert.equal(r.changes, 0);
    assert.deepEqual(calls, mode === 'incomplete' ? ['overview', 'detail'] : ['overview']);
  }
});
test('許可や余裕がないとき、未分類の失敗や完全な読取では追加の説明を表示しません', async () => {
  for (const mode of ['no_reason', 'complete', 'last'] as const) {
    const {calls, prompts} = await run(mode);
    assert.deepEqual(calls, ['overview']);
    assert(!prompts.join('').includes(help));
  }
  for (const options of [
    {guideReads: undefined},
    {selectReadings: undefined},
    {tools: [{...tools[0], readGroup: undefined}, alternative]},
    {tools: [tools[0], {...alternative, readPurpose: undefined}]},
    {tools: [tools[0], {...alternative, readGroup: 'different'}]}
  ]) {
    const {calls, prompts} = await run('partial', options);
    assert.deepEqual(calls, ['overview']);
    assert(!prompts.join('').includes(help));
  }
});
test('長さは一覧全体の符号化後に測り、表示枠からあふれる組の一部分だけを優先しません', async () => {
  const large = {...alternative, readHelp: '"'.repeat(350)};
  const {views} = await run('partial', {tools: [tools[0], large, {...large, name: 'detail2'}]});
  assert.equal(views[1].tools[1].length, 4);
  assert.equal(views[1].tools[2].length, 4);
  for (const note of ['\u202E無効', '複数\n行', '\uDFFF', 'A'.repeat(1025)]) {
    const {views: v} = await run('partial', {tools: [tools[0], {...alternative, readHelp: note}]});
    assert.equal(v[1].tools[1].length, 4);
  }
});
test('必須の読取が残るときは別の候補を同等の手段として案内しません', async () => {
  const {calls, prompts} = await run('partial', {plan: {reads: 1, changes: 0, required: ['overview']}});
  assert.deepEqual(calls, ['overview']);
  assert(!prompts.join('').includes(help));
});
test('開始時の指定を固定し、途中の書き換えで他グループの説明を開示しません', async () => {
  const list: LocalActions['tools'] = structuredClone(tools);
  const {calls, views, prompts} = await run('partial', {tools: list}, () => {
    list[1].readGroup = 'unrelated';
    list[1].readHelp = '変更した説明';
    list[4].readGroup = group;
  });
  assert.deepEqual(calls, ['overview', 'detail']);
  assert.equal(views[1].tools[1][4], help);
  assert.equal(views[1].tools.at(-1).length, 4);
  assert(!prompts.join('').includes('変更した説明'));
});
test('用途の表示と同じ上限を共有し、1バイト足りなければ元の一覧を保ちます', async () => {
  const base = [tools[0], alternative];
  const encode = base.map(t => [t.kind, t.name, t.signature, t.readPurpose]);
  const spare = 18000 - Buffer.byteLength(JSON.stringify(encode)) - Buffer.byteLength(JSON.stringify(help)) - 1;
  for (const gap of [0, 1]) {
    const {views, calls} = await run('partial', {
      tools: [{...base[0], signature: 's'.repeat(spare + gap)}, alternative]
    });
    assert.equal(views[1].tools[1].length, gap ? 4 : 5);
    assert.equal(calls.length, gap ? 1 : 2);
    if (!gap) assert.equal(Buffer.byteLength(JSON.stringify(views[1].tools)), 18000);
  }
});
test('複数グループや分類不能の候補が混じる場合に、絞り込みの説明を取り違えません', () => {
  const list = [
    ...tools,
    {...alternative, name: 'outside', readGroup: 'unrelated'},
    {...alternative, name: 'invalid', readGroup: '\u202E'}
  ];
  const menu = readMenu(
    list,
    list.map(t => [t.kind, t.name, t.signature]),
    4096
  )!;
  for (const names of [['overview', 'other'], ['overview', 'invalid'], ['invalid'], ['manual'], ['remove']]) {
    assert.equal(menu.alternatives(names), undefined);
  }
  assert.equal(menu.alternatives(['overview', 'overview'])?.[1][4], help);
});
