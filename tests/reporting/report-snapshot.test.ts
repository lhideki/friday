import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {registerHooks} from 'node:module';
import test from 'node:test';
import {RunStore} from '../../src/persistence/run-store.ts';

test('報告の読取では印刷ブラウザー・モデル・実行環境を読み込みません', async t => {
  const loaded = new Set<string>();
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (['playwright', '@openai/agents-core', 'node:worker_threads'].includes(specifier)) loaded.add(specifier);
      return next(specifier, context);
    }
  });
  t.after(() => hooks.deregister());
  const {exportSnapshot, reportAtSequence} = await import('../../src/reporting/report-files.ts');
  assert.equal(exportSnapshot, (await import('../../src/reporting/report-snapshot.ts')).exportSnapshot);
  const {questionView} = await import('../../src/reporting/question-view.ts');
  const {db} = new RunStore(':memory:', new Map());
  t.after(() => db.close());
  const id = randomUUID();
  const report = {id, seq: 1, rev: 1, status: 'running'};
  db.prepare('INSERT INTO events VALUES(?,1,?)').run(
    id,
    JSON.stringify({seq: 1, rev: 1, type: 'plan', definition: {tasks: []}, report})
  );
  db.exec('PRAGMA query_only = ON');
  assert.deepEqual(exportSnapshot(db, id), {report: {...report, metrics: {rev: 1, tests: []}}, files: {}});
  assert.deepEqual(reportAtSequence(db, id), report);
  assert.deepEqual(questionView(db, id, 1).records, []);
  assert.deepEqual([...loaded], []);
});

test('報告の時点・版・反復で成果を限定し、明示した比較画像と確認済みの調査だけ過去に遡ります', async t => {
  const {exportSnapshot} = await import('../../src/reporting/report-files.ts');
  const {db} = new RunStore(':memory:', new Map());
  t.after(() => db.close());
  const id = randomUUID();
  const save = db.prepare('INSERT INTO events VALUES(?,?,?)');
  const put = db.prepare('INSERT INTO artifacts VALUES(?,?,?,?,?)');
  const report = {
    id,
    rev: 2,
    iteration: 3,
    status: 'completed',
    metrics: {},
    doubts: [],
    brief: {answer: true, mobile: true, comparison: {iteration: 1}},
    manager: {researchFiles: [{name: 'research-1.json'}, {name: 'research-4.json'}, {name: 'spec.json'}]}
  };
  for (const [seq, fields] of [
    [2, {status: 'paused'}],
    [4, {}],
    [6, {doubts: ['確認中']}],
    [8, {iteration: 4}]
  ] as const)
    save.run(id, seq, JSON.stringify({report: {...report, seq, ...fields}}));
  for (const name of ['preview.png', 'mobile.png', 'answer.json', 'research-1.json', 'research-4.json', 'spec.json']) {
    put.run(id, 1, 3, name, '別の版');
    put.run(id, 2, 1, name, '反復1');
    put.run(id, 2, 2, name, '反復2');
    put.run(id, 2, 5, name, '未来');
    put.run(randomUUID(), 2, 3, name, '別の実行');
  }
  put.run(id, 2, 3, 'preview.png', '確定画面');
  put.run(id, 2, 3, 'mobile.png', '確定モバイル');
  put.run(id, 2, 4, 'mobile.png', '単独のモバイル');
  put.run(id, 2, 4, 'answer.json', '確定本文');
  db.exec('PRAGMA query_only = ON');
  const at = (seq: number) => exportSnapshot(db, id, seq, {activity: false});
  assert.equal(at(1), undefined);
  assert.deepEqual(at(3)?.files, {});
  assert.equal(at(5)?.report.seq, 4);
  assert.deepEqual(at(5)?.files, {
    'preview.png': '確定画面',
    'mobile.png': '確定モバイル',
    'mobile-before.png': '反復1',
    'research-1.json': '反復2'
  });
  assert.deepEqual(at(7)?.files, {});
  assert.deepEqual(at(8)?.files, {'answer.json': '確定本文', 'research-1.json': '反復2'});
});

test('質問履歴は選んだ報告までの直近100件を古い順で返し、費用は現在の予約を含めます', async t => {
  const {questionView} = await import('../../src/reporting/question-view.ts');
  assert.equal(questionView, (await import('../../src/reporting/report-questions.ts')).questionView);
  const {db} = new RunStore(':memory:', new Map());
  t.after(() => db.close());
  const id = randomUUID();
  const save = db.prepare('INSERT INTO events VALUES(?,?,?)');
  for (const seq of [1, 3])
    save.run(
      id,
      seq,
      JSON.stringify({
        seq,
        definition: seq === 1 ? {tasks: []} : undefined,
        report: {id, seq, status: 'paused', metrics: {}}
      })
    );
  const add = db.prepare('INSERT INTO questions(run,seq,data) VALUES(?,?,?)');
  for (let i = 0; i <= 100; i++) add.run(id, 1, JSON.stringify({seq: 1, question: String(i)}));
  add.run(id, 3, JSON.stringify({seq: 3, question: '後の報告'}));
  add.run(randomUUID(), 1, JSON.stringify({seq: 1, question: '別の実行'}));
  const bill = db.prepare('INSERT INTO consultations VALUES(?,?,?,?,?,?)');
  bill.run(randomUUID(), 'question:' + id, id, 20, 'settled', '{}');
  bill.run(randomUUID(), 'question:' + id, id, 30, 'pending', '{}');
  db.exec('PRAGMA query_only = ON');
  const view = questionView(db, id, 2);
  assert.equal(view.seq, 1);
  assert.deepEqual(
    view.records.map(r => r.question),
    Array.from({length: 100}, (_, i) => String(i + 1))
  );
  assert.deepEqual(view.account, {count: 2, spent: 50, pending: 1, held: 30});
  assert.equal(questionView(db, id, 3).records.at(-1)?.question, '後の報告');
});
