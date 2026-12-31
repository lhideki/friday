import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';

const source = {
  kind: 'read' as const,
  name: 'search',
  signature: 'key,filter?',
  readGroup: 'local-set',
  readPurpose: '一致を検索',
  readHelp: 'key は表示名、filter は区分です。'
};
const exact = {
  ...source,
  name: 'record',
  signature: 'id',
  readPurpose: '項目を識別番号で取得',
  readHelp: 'id は整数です。'
};
const tools: LocalActions['tools'] = [
  source,
  exact,
  {...exact, kind: 'change', name: 'write', readHelp: '変更専用'},
  {...exact, kind: 'describe', name: 'manual', readHelp: '説明専用'},
  {...exact, name: 'different', readGroup: 'other', readHelp: '別の参照先'}
];
const search = {name: 'search', argumentsJson: '{"key":"記録"}'};
const lookup = {name: 'record', argumentsJson: '{"id":4}'};
const next = {outcome: 'next', actions: [lookup], extension: [], sources: [], focus: []};
const finish = {...next, outcome: 'ready', actions: [], sources: [2]};
const decline = {...next, outcome: 'blocked', actions: []};
type Result = Awaited<ReturnType<LocalActions['invoke']>>;
type View = {
  events: {
    index: number;
    name: string;
    emptyArray?: true;
    data?: string;
    readHelp?: string;
    omitted: boolean;
    argumentsJson?: string;
  }[];
  coverage: {complete: number[]; unavailable: number[]};
  status: {pendingRequired: string[]};
  tools: string[][];
  readOptions?: {name: string; readHelp: string}[];
};
const ok = (data: string, truncated = false) => ({ok: true as const, data, truncated});
async function flow(results: Result[], steps: unknown[], options: Partial<LocalActions> = {}) {
  const prompts: string[] = [],
    trace: string[] = [],
    efforts: Array<string | undefined> = [];
  const views: View[] = [];
  const host = localActions({
    mission: '表示名と番号で対象を確認します。',
    plan: {reads: 1, changes: 0, required: []},
    guideReads: 'routes',
    selectReadings: 'required',
    limits: {calls: 6, turns: 5, changes: 0},
    tools,
    readRecoveryEffort: 'medium',
    async select({prompt, effort}) {
      const v = JSON.parse(prompt.split('\n').at(-1)!) as View;
      const size = (x: unknown) => Buffer.byteLength(JSON.stringify(x));
      assert(size(v.events) + (v.readOptions ? size({readOptions: v.readOptions}) : 0) <= 12600);
      prompts.push(prompt);
      views.push(v);
      efforts.push(effort);
      return JSON.stringify(steps.shift());
    },
    async invoke(op) {
      trace.push(op.name);
      return results.shift() ?? {ok: false};
    },
    ...options
  });
  const {receipt, events} = await runOperations(host, new AbortController().signal);
  return {receipt, events, trace, views, prompts, efforts};
}
const first = {...next, actions: [search]};

test('空配列を取得した条件の説明と同じ参照先の別の手段を提示し、確認済みの値で根拠を取り直せます', async () => {
  const {prompts, trace, views, efforts, receipt, events} = await flow(
    [ok(' [\n\t ] '), ok('項目の本文')],
    [first, next, finish]
  );
  const v = views[1];
  assert.equal(v.events[0].emptyArray, true);
  assert.equal(v.events[0].readHelp, source.readHelp);
  assert.equal(v.events[0].argumentsJson, search.argumentsJson);
  assert.equal(v.tools.find(t => t[1] === 'record')?.[4], exact.readHelp);
  assert.match(prompts[1], /空配列/);
  assert.doesNotMatch(prompts[1], /変更専用|説明専用|別の参照先|local-set/);
  assert.equal(views[2].events[0].readHelp, undefined);
  assert.deepEqual(trace, ['search', 'record']);
  assert.deepEqual(efforts, [undefined, undefined, undefined]);
  assert.equal(receipt.outcome, 'observed');
  assert.equal(receipt.reads, 2);
  assert.equal(events[0].selection, undefined);
  assert.equal(events[1].selection?.length, 1);
});

test('空配列は失敗と区別し、該当なしの根拠として明示的に選べます', async () => {
  const r = await flow([ok('[]')], [first, {...finish, sources: [1]}], {
    mission: '指定の照合で該当する記録があるかを確認します。',
    limits: {calls: 1, turns: 2, changes: 0}
  });
  assert.equal(r.views[1].events[0].emptyArray, true);
  assert.equal(r.views[1].events[0].readHelp, undefined);
  assert.deepEqual(r.views[1].tools, []);
  assert.deepEqual(r.views[1].coverage.complete, [1]);
  assert.deepEqual(r.views[1].coverage.unavailable, []);
  assert.equal(r.receipt.outcome, 'observed');
  assert.deepEqual([r.receipt.calls, r.receipt.turns, r.receipt.failures, r.receipt.selectedReads], [1, 2, 0, 1]);
});

test('空文字、文字列中の表記、入れ子、途中切れ、失敗、説明では空配列を表示しません', async () => {
  for (const value of [
    ok(''),
    ok('[0]'),
    ok('[[]]'),
    ok('{"entries":[]}'),
    ok('"[]"'),
    ok('[] trailing'),
    ok('\u00a0[]'),
    ok('[]', true),
    {ok: false as const}
  ]) {
    const r = await flow([value], [first, decline]);
    assert.equal(r.views[1].events[0].emptyArray, undefined);
  }
  const r = await flow([ok('[]')], [{...first, actions: [{name: 'manual', argumentsJson: '{}'}]}, decline]);
  assert.equal(r.views[1].events[0].emptyArray, undefined);
});

test('必須機能の条件は残し、空のまま同じ要求を繰り返しても再実行しません', async () => {
  const r = await flow([ok('[]')], [first, first, first], {plan: {reads: 1, changes: 0, required: ['record']}});
  assert.equal(r.views[1].events[0].emptyArray, true);
  assert.deepEqual(r.views[1].status.pendingRequired, ['record']);
  assert.equal(r.views[1].readOptions?.[0].readHelp, exact.readHelp);
  assert.equal(r.views[1].tools.find(t => t[1] === 'record')?.[4], undefined);
  assert.equal(r.views[2].events[0].readHelp, undefined);
  assert.deepEqual(r.trace, ['search']);
  assert.equal(r.receipt.outcome, 'stalled');
});

test('異なる参照先の空配列は個別に扱い、現行の表示を押し出しません', async () => {
  const other = {name: 'different', argumentsJson: '{"id":7}'};
  const requests = [search, other, lookup];
  for (const fill of [1200, 2400, 3700]) {
    const command = {...first, actions: requests};
    const a = await flow([ok('[]'), ok('[]'), ok('文'.repeat(fill))], [command, decline]);
    const b = await flow([ok('[]'), ok('[]'), ok('文'.repeat(fill))], [command, decline], {guideReads: 'pending'});
    const v = a.views[1];
    assert.deepEqual(
      v.events.map(e => [e.data, e.omitted, e.argumentsJson]),
      b.views[1].events.map(e => [e.data, e.omitted, e.argumentsJson])
    );
    assert(v.events.slice(0, 2).every(e => e.emptyArray === true));
    assert(!v.tools.some(t => t[4]));
  }
});

test('混み合った表示で引数ごと隠れた読取は、空配列の印も引数説明も出しません', async () => {
  const calls = [1, 2, 3].map(n => ({...search, argumentsJson: JSON.stringify({key: '文'.repeat(1800) + n})}));
  const r = await flow([ok('[]'), ok('[]'), ok('[]')], [{...first, actions: calls}, decline]);
  const [hidden, ...visible] = r.views[1].events;
  assert(hidden.omitted && !hidden.data && !hidden.argumentsJson);
  assert.equal(hidden.emptyArray, undefined);
  assert.equal(hidden.readHelp, undefined);
  assert(visible.every(v => v.emptyArray && v.data === '[]' && v.argumentsJson));
  assert.equal(visible.filter(v => v.readHelp).length, 1);
  assert.equal(r.receipt.calls, 3);
});

test('試行前に指定した範囲でのみ、完全な結果に結び付いた説明を表示します', async () => {
  for (const note of ['\u202e逆向き', '改\n行', '文'.repeat(350), '\ud800']) {
    const r = await flow([ok('[]')], [first, decline], {tools: [{...source, readHelp: note}]});
    assert.equal(r.views[1].events[0].emptyArray, true);
    assert.equal(r.views[1].events[0].readHelp, undefined);
  }
  for (const mode of [{guideReads: 'pending' as const}, {selectReadings: undefined}, {guideReads: undefined}]) {
    const openLegacy = {...first, sources: undefined};
    const stopLegacy = {...decline, sources: undefined};
    const r = await flow([ok('[]')], 'selectReadings' in mode ? [openLegacy, stopLegacy] : [first, decline], mode);
    assert.equal(r.views[1].events[0].emptyArray, undefined);
    assert.equal(r.views[1].events[0].readHelp, undefined);
  }
});
