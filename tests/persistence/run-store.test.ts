import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {registerHooks} from 'node:module';
import test from 'node:test';

// Exercise the actual read path without importing the dashboard or starting a run.
test('履歴の参照にモデル、印刷ブラウザー、ツール実行環境を読み込みません', async t => {
  const loaded = new Set<string>();
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (['@openai/agents-core', 'playwright', 'node:worker_threads'].includes(specifier)) loaded.add(specifier);
      return next(specifier, context);
    }
  });
  t.after(() => hooks.deregister());
  const {RunStore} = await import('../../src/persistence/run-store.ts');
  const store = new RunStore(':memory:', new Map());
  t.after(() => store.db.close());
  const id = randomUUID();
  const run = {id, status: 'cancelled', rev: 1, iteration: 1, seq: 3};
  store.db.prepare('INSERT INTO runs VALUES(?,?)').run(id, JSON.stringify(run));
  const save = store.db.prepare('INSERT INTO events VALUES(?,?,?)');
  for (const seq of [1, 3]) {
    const report = {id, seq, status: seq === 1 ? 'paused' : 'cancelled'};
    save.run(id, seq, JSON.stringify({seq, report}));
  }
  const bill = store.db.prepare('INSERT INTO consultations VALUES(?,?,?,?,?,?)');
  const account = 'question:' + id;
  bill.run(randomUUID(), account, id, 20, 'settled', '{}');
  bill.run(randomUUID(), account, id, 15, 'unknown', '{"reserved":10}');
  bill.run(randomUUID(), account, id, 30, 'pending', '{}');
  bill.run(randomUUID(), 'draft:' + id, id, 40, 'settled', '{}');

  // The current account includes outstanding caps. Historic events stay frozen.
  assert.deepEqual(store.state(id).questionUsage, {count: 3, pending: 2, spent: 65, held: 40});
  assert.equal(store.report(id, 0), undefined);
  assert.deepEqual(store.report(id, 2), {id, seq: 1, status: 'paused'});
  assert.deepEqual(store.report(id), {id, seq: 3, status: 'cancelled'});
  assert.equal(store.db.prepare('SELECT state FROM runs WHERE id=?').get(id)?.state, JSON.stringify(run));
  assert.deepEqual([...loaded], []);
});

test('過去の成果物も許可された拡張子だけで公開し、保存時の名前を保ちます', async t => {
  const {RunStore} = await import('../../src/persistence/run-store.ts');
  const store = new RunStore(':memory:', new Map());
  t.after(() => store.db.close());
  const id = randomUUID();
  const put = store.db.prepare('INSERT INTO artifacts VALUES(?,1,?,?,?)');
  put.run(id, 1, 'artifact.txt', 'example');
  put.run(id, 1, 'spec.json', '{"extension":"csv"}');
  assert.equal(store.files(id, 1, 1)['result.csv'], 'example');
  assert.equal(store.files(id, 1, 1, true)['artifact.txt'], 'example');
  put.run(id, 2, 'spec.json', '{"extension":"csv.tmp"}');
  assert.throws(() => store.files(id, 1, 2));
  assert.equal(store.files(id, 1, 1)['result.csv'], 'example');
});
