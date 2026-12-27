import assert from 'node:assert/strict';
import type {TestContext} from 'node:test';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fleetCheck} from '../../src/cli/fleet-check.ts';
import type {MissionInput} from '../../src/contracts/index.ts';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {coordination} from '../../src/shared/coordination.ts';
import {counter} from '../fixtures/artifact-fixture.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const mission = 'タスク管理アプリを作成し、スマホでの使いやすさを利用者の観点で確認してください。';
const artifact = {name: 'result.html', bytes: Buffer.byteLength(counter.T2.content)};
const criteria = {checks: counter.T3.criteria.map(c => c.requirement)};

async function harness(t: TestContext, parallel = false) {
  const {provider, chats} = await fakeProvider(undefined, counter);
  const complete = provider.complete.bind(provider);
  const active = new Set<string>(),
    overlaps: string[][] = [];
  const {promise, resolve} = Promise.withResolvers<void>();
  // The first specialist cannot return until its peer is inside the adapter.
  // A serial scheduler with simultaneous "start" events cannot pass.
  provider.complete = async req => {
    assert.ok(req.task != null);
    active.add(req.task);
    try {
      if (parallel && ['T2', 'T3'].includes(req.task)) {
        if (active.has('T2') && active.has('T3')) resolve();
        await Promise.race([
          promise,
          delay(2000, undefined, {ref: false}).then(() => {
            throw Error('並列の相手が到着していません。');
          })
        ]);
      }
      overlaps.push([...active]);
      await delay(8);
      return await complete(req);
    } finally {
      active.delete(req.task);
    }
  };
  const runtime = new Runtime({
    dir: ':memory:',
    provider,
    inspectUser: async () => Array.from({length: 5}, (_, i) => ({name: '試行 ' + i, ok: true})),
    runner: async () => [{name: '検証', target: 'T3', ok: true}]
  });
  t.after(() => runtime.close());
  async function run(options: MissionInput = {}) {
    const state = await runtime.wait(runtime.start({mission, iterations: 1, ...options}));
    const trace = fleetCheck(runtime.db, state.id);
    return {state, trace, events: runtime.read(state.id).events};
  }
  return {run, chats, overlaps, prompt: (id: string) => expectValue(chats.find(c => c.task === id)).prompt};
}

test('Auto の階層型で両担当が同時に応答を待ち、仕様と両方の決定と査読が担当間を往復します', async t => {
  const {run, prompt, overlaps} = await harness(t, true);
  const {state, trace, events} = await run();
  assert.equal(state.status, 'completed');
  assert.ok(trace);
  assert.equal(trace.strategy, 'hierarchical');
  assert.deepEqual(trace.issues, []);
  assert.ok(overlaps.some(tasks => tasks.includes('T2') && tasks.includes('T3')));
  assert.ok(trace.batches.some(b => b.peak === 2 && b.peakMs > 0 && b.calls.some(c => c.task === 'T2')));
  for (const target of ['T2', 'T3']) {
    assert.match(prompt(target), /"contract":"count で total/);
    assert.ok(trace.receipts.some(m => m.task === 'T1' && m.target === target && m.kind === 'spec' && m.from !== m.to));
  }
  assert.doesNotMatch(prompt('T3'), /"name":"result.html","bytes":/);
  const result = prompt('T4');
  const data = result.split('\n').find(line => line.startsWith('確認済みの仕様と中間成果'));
  assert.ok(data != null);
  assert.deepEqual(JSON.parse(data.slice(data.indexOf('{'))).prior, {artifact, criteria});
  assert.doesNotMatch(result, /Object\.fromEntries|<!doctype/i);
  assert.match(result, /技術査読の所見です/);
  for (const [task, kind] of [
    ['T2', 'artifact'],
    ['T3', 'criteria'],
    ['Q1', 'support']
  ]) {
    const ack: (typeof trace.receipts)[number] = expectValue(
      trace.receipts.find(m => m.target === 'T4' && m.task === task)
    );
    assert.equal(ack.kind, kind);
    assert.equal(ack.to, 'lead');
    assert.equal(events[ack.source - 1].type, 'finish');
    assert.equal(events[ack.recipient - 1].type, 'model_call');
    assert.ok(ack.source < ack.recipient);
  }
  assert.doesNotMatch(JSON.stringify(trace), /検証用の受け渡し画面|技術査読の所見/);
  assert.equal(state.criteriaFacts, undefined);
  assert.ok(state.cost <= state.plan.config.budget);
  const incomplete = coordination(
    state.plan,
    events.slice(
      0,
      events.findIndex(e => e.type === 'usage' && e.task === 'T2')
    )
  );
  assert.ok(!incomplete.receipts.some(m => m.target === 'T4'));
  const altered = structuredClone(events);
  expectValue(altered.find(e => e.type === 'model_call' && e.task === 'T4' && e.received)?.received)[0].event_id +=
    '-bad';
  assert.equal(coordination(state.plan, altered).issues.length, 1);
});

test('Auto の単一構成は同じ個体が前の結果を参照して順次処理します', async t => {
  const {run, overlaps, prompt} = await harness(t);
  const {state, trace} = await run({mission: '1個体でタスク管理アプリを作成してください。'});
  assert.equal(state.status, 'completed');
  assert.ok(trace);
  assert.equal(trace.strategy, 'single');
  assert.ok(overlaps.every(tasks => tasks.length === 1));
  assert.equal(trace.peak, 1);
  assert.equal(trace.parallelMs, 0);
  assert.ok(trace.receipts.every(m => m.from === m.to));
  assert.ok(prompt('T3').includes(JSON.stringify(artifact)));
  assert.ok(prompt('T4').includes(JSON.stringify(criteria)));
});

test('すべての構成で同じ命題を実行し、合流前に担当者と成果の受け渡しを確認します', async t => {
  const {run, chats} = await harness(t);
  for (const [strategy, definition] of Object.entries(taxonomy.structures)) {
    const {state, trace, events} = await run({strategy});
    assert.equal(state.status, 'completed', strategy);
    assert.ok(trace);
    assert.equal(trace.strategy, strategy);
    assert.deepEqual(trace.issues, []);
    assert.ok(trace.receipts.some(m => m.target === 'T4' && m.task === 'T2'));
    if (['single', 'hierarchical'].includes(strategy)) continue;
    const {exchange, seq} = expectValue(events.find(e => e.type === 'coordination'));
    assert.ok(exchange);
    assert.equal(exchange.strategy, strategy);
    assert.ok(expectValue(chats.findLast(c => c.task === 'T4')).prompt.includes(definition.name));
    assert.match(expectValue(chats.findLast(c => c.task === 'T4')).prompt, /分担　成果物の作成＝.+、.+＝/);
    assert.deepEqual(
      exchange.receipts.map(r => r.task).sort(),
      expectValue(state.plan.tasks.find(t => t.id === 'T4')).deps.toSorted()
    );
    for (const receipt of exchange.receipts) {
      const source = events.find(e => e.event_id === receipt.source);
      assert.ok(source);
      assert.equal(source.type, 'finish');
      assert.equal(source.instance, receipt.owner);
      assert.ok(source.seq < seq);
    }
    assert.equal(
      exchange.messages.some(m => m.protocol === 'peerReview'),
      definition.protocols.includes('peerReview')
    );
    assert.ok(events.every(e => e.total + e.reserved <= state.plan.config.budget));
  }
});

test('モックの同時割当を実モデルの並列処理と区別します', async t => {
  const r = new Runtime({dir: ':memory:', runner: async () => [{name: '試験', ok: true}]});
  t.after(() => r.close());
  const s = await r.wait(
    r.start({mission: 'タスク管理アプリを作成。追加の査読は不要です。', fault: false, iterations: 1})
  );
  const trace = fleetCheck(r.db, s.id);
  assert.equal(s.status, 'completed');
  assert.equal(s.batches.T2, s.batches.T3);
  assert.ok(trace);
  assert.equal(trace.mode, 'mock');
  assert.equal(trace.peak, 0);
  assert.ok(trace.links.length > 0);
  assert.deepEqual(trace.receipts, []);
});

test('文書作成と検索の受け渡しを全構成で検査し、独立並列型は統合まで他の原稿を読みません', async t => {
  const sections = [{heading: '準備', body: '集合場所を確認してください。'}];
  const {provider, chats, searches} = await fakeProvider(undefined, {
    T1: {
      title: '参加案内',
      summary: '当日の案内です。',
      points: ['場所の確認'],
      criteria: ['準備を含める'],
      delegation: {flow: 'draftFirst', production: '当日案内の作成', analysis: '記載漏れの確認'}
    },
    T2: {sections},
    T3: {points: ['場所の確認が必要です。']},
    T4: {title: '参加案内', summary: '準備のご案内です。', sections}
  });
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  for (const strategy of Object.keys(taxonomy.structures)) {
    const before = searches.length;
    const s = await r.wait(
      r.start({
        strategy,
        mission: '公式情報をWeb検索してイベント参加案内の文書を作成してください。',
        budget: 1000000,
        iterations: 1
      })
    );
    assert.equal(s.status, 'completed', strategy + ' ' + expectValue(r.read(s.id).events.at(-1)).text);
    assert.equal(s.plan.resolved, strategy);
    assert.equal(s.plan.delivery.format, 'text');
    assert.equal(searches.length - before, 1);
    const trace = fleetCheck(r.db, s.id);
    assert.ok(trace);
    assert.deepEqual(trace.issues, [], strategy);
    const t3 = chats.findLast(c => c.task === 'T3');
    assert.ok(t3);
    assert.equal(t3.prompt.includes(sections[0].body), strategy !== 'independent', strategy);
    assert.ok(expectValue(chats.findLast(c => c.task === 'T4')).prompt.includes(sections[0].body));
    assert.equal(
      expectValue(s.plan.tasks.find(t => t.id === 'T3')).deps.includes('T2'),
      strategy !== 'independent',
      strategy
    );
    assert.ok(s.cost <= s.plan.config.budget && !s.reserved);
  }
});
