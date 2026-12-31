import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {collectReadings} from '../../src/tools/operations/readings.ts';

const read = (id: string) => ({name: 'inspect', argumentsJson: JSON.stringify({id})});
const area = '必要な参照番号';
const lookup = '次の照合情報';
const ref = 'M✳-513';
const original = '資料'.repeat(1040) + ' ' + area + ' 〔基準〕 ' + '🫧'.repeat(1450);
const help = 'id の選び方。' + '対象の一致を確認します。'.repeat(12) + ' 参照番号で指定します。';
const fragment = '行'.repeat(1300) + ' ' + lookup + ' 〔' + ref + '〕 ' + '続'.repeat(1300);
const next = (id: string) =>
  JSON.stringify({outcome: 'next', actions: [read(id)], extension: [], focus: [], sources: []});
const stop = JSON.stringify({outcome: 'blocked', actions: [], extension: [], focus: [], sources: []});
async function experiment(
  mode: 'cut' | 'miss' | 'failed' | 'full' | 'off' | 'pin' | 'forged' | 'fresh' | 'cost' | 'brief'
) {
  const actions: string[] = [],
    views: string[] = [];
  const large = mode === 'cost' ? '😀'.repeat(650) : 'range';
  const plan = {reads: 1, required: ['inspect'], changes: 0};
  const {receipt: r, events} = await runOperations(
    localActions({
      mission:
        area +
        ' と ' +
        (mode === 'brief' ? '情報' : lookup) +
        ' を照合します。' +
        (mode === 'miss' || mode === 'failed' ? '再照会には「' + ref + '」を使います。' : ''),
      guideReads: mode === 'off' ? undefined : 'pending',
      selectReadings: 'required',
      limits: {turns: 4, calls: 3, changes: 0},
      plan,
      tools: [{kind: 'read', name: 'inspect', signature: 'id', readHelp: help}],
      async invoke(action, _signal, ticket) {
        assert(!ticket);
        const id = JSON.parse(action.argumentsJson).id;
        actions.push(id);
        if (id === 'first') return {ok: true, truncated: false, data: original};
        if (id === large) {
          if (mode === 'failed' || mode === 'miss')
            return {ok: false, failure: mode === 'failed' ? 'execution' : 'arguments'};
          return {ok: true, truncated: mode !== 'full', data: fragment};
        }
        assert.equal(id, ref);
        return {ok: true, truncated: false, data: '〔' + ref + '〕 照合済み'};
      },
      async select({prompt}) {
        views.push(prompt);
        const v = JSON.parse(prompt.split('\n').at(-1)!);
        const rows = v.events;
        assert(
          Buffer.byteLength(JSON.stringify(rows)) +
            (v.readOptions ? Buffer.byteLength(JSON.stringify({readOptions: v.readOptions})) : 0) <=
            12600
        );
        if (!rows.length)
          return mode === 'fresh'
            ? JSON.stringify({...JSON.parse(next('first')), actions: [read('first'), read(large)]})
            : next('first');
        if (rows.length === 1) {
          assert.equal(rows[0].data, original);
          if (mode === 'pin')
            return JSON.stringify({...JSON.parse(next(large)), focus: [{index: 1, from: 0, find: '〔基準〕'}]});
          return next(large);
        }
        const [a, b] = rows;
        if (mode === 'fresh' || mode === 'off' || mode === 'pin') return stop;
        if (rows.length === 2) {
          if (mode === 'forged')
            return JSON.stringify({
              outcome: 'ready',
              sources: [2],
              actions: [],
              extension: [],
              focus: [{index: 2, from: 0, find: lookup}]
            });
          if (!b.argumentsJson || !b.readHelp?.includes('参照番号で指定') || !a.argumentsJson) return stop;
          if (!b.ok) return b.failure ? next(v.request.match(/「([^」]+)」/u)[1]) : stop;
          const id = (b.data ?? b.window?.data ?? '').match(/〔([^〕]+)〕/u)?.[1];
          return id ? next(id) : stop;
        }
        assert(v.coverage.whole.includes(1));
        if (!rows[2].data?.includes('照合済み')) return stop;
        return JSON.stringify({outcome: 'ready', sources: [1, 3], focus: [{index: 1, from: 0, find: '〔基準〕'}]});
      }
    }),
    new AbortController().signal
  );
  const post = JSON.parse(views[mode === 'fresh' ? 1 : 2].split('\n').at(-1)!);
  return {r, events, post, actions, large, views};
}
test('直前に全文を見た記録が表示枠を占めても、新しい断片を絞り込んで根拠を選べます', async () => {
  for (const mode of ['cut', 'cost'] as const) {
    const {r, events, post, actions, large} = await experiment(mode);
    const [a, b] = post.events;
    assert.equal(b.readHelp, help, mode);
    assert.equal(b.argumentsJson, read(large).argumentsJson);
    assert(b.truncated && (b.data ?? b.window?.data).includes(ref));
    assert(a.omitted && a.window.data.includes(area));
    assert.equal(a.window.data, Array.from(original).slice(a.window.start, a.window.end).join(''));
    assert.equal(a.argumentsJson, read('first').argumentsJson);
    assert.deepEqual(post.coverage.redisplay, [1]);
    assert.deepEqual([r.outcome, r.calls, r.turns, r.selectedReads], ['observed', 3, 4, 2]);
    assert.deepEqual(actions, ['first', large, ref]);
    assert(!collectReadings(events).pages.some(p => p.index === 2));
    assert.equal(collectReadings(events).pages[0].text, original);
  }
});
test('絞り込み用の断片では短い語句も位置の手がかりに使い、絞り込んだ原文で確かめます', async () => {
  const {r, post} = await experiment('brief');
  assert(post.events[1].truncated && post.events[1].window?.data.includes(ref));
  assert.deepEqual([r.outcome, r.reads, r.selectedReads], ['observed', 2, 2]);
});
test('取得失敗と引数の不一致を伝え、失敗した読取を再送せず別の取得で確認します', async () => {
  for (const mode of ['miss', 'failed'] as const) {
    const {r, post, actions} = await experiment(mode);
    assert.equal(post.events[1].readHelp, help);
    assert.equal(post.events[1].failure, mode === 'miss' ? 'arguments' : 'execution');
    assert.deepEqual(actions, ['first', 'range', ref]);
    assert.deepEqual([r.outcome, r.calls, r.failures, r.reads], ['observed', 3, 1, 2]);
  }
});
test('表示できた断片も回答の根拠に昇格させません', async () => {
  const {r, post, actions} = await experiment('forged');
  assert(post.events[1].truncated && post.events[1].argumentsJson);
  assert(post.events[1].readHelp);
  assert.deepEqual([r.outcome, r.decision, r.selectedReads, actions.length], ['blocked', 'invalid', undefined, 2]);
});
test('現在の組の完全な原文、明示した範囲、既定の挙動は保持します', async () => {
  for (const mode of ['off', 'fresh', 'pin', 'full'] as const) {
    const {r, post, actions} = await experiment(mode);
    const [a, b] = post.events;
    if (mode === 'pin') {
      assert.deepEqual(post.coverage.kept, [1]);
      assert((a.data ?? a.window?.data).includes('〔基準〕'));
    } else if (mode === 'full') assert.equal(b.data, fragment);
    else assert.equal(a.data, original);
    assert.equal(actions.length, 2);
    assert.equal(r.outcome, 'blocked');
  }
});
