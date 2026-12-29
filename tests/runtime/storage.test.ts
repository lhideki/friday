import assert from 'node:assert/strict';
import test from 'node:test';
import {prepareAttachments} from '../../src/planning/attachments.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {createRun} from '../../src/runtime/state.ts';

test('現在の検査結果が履歴や保存ファイルと一致しない場合は試験合格を確定しません', async t => {
  for (const damage of [
    "DELETE FROM artifacts WHERE name='tests.json'",
    "UPDATE artifacts SET body='[]' WHERE name='tests.json'",
    "UPDATE artifacts SET body='invalid' WHERE name='tests.json'",
    "UPDATE events SET data=json_set(data,'$.iteration',99) WHERE seq=NEW.seq",
    "UPDATE events SET data=json_set(data,'$.reports[0].name','別の検査') WHERE seq=NEW.seq",
    "UPDATE events SET data=json_set(data,'$.userChecks',json('[{}]')) WHERE seq=NEW.seq"
  ]) {
    const r = new Runtime({dir: ':memory:', runner: async () => [{name: '作成', ok: true}]});
    t.after(() => r.close());
    r.db.exec(`CREATE TRIGGER mismatch AFTER INSERT ON events
      WHEN json_extract(NEW.data,'$.task')='T5' AND json_extract(NEW.data,'$.type')='finish'
      BEGIN ${damage}; END`);
    const s = await r.wait(r.start({mode: 'single', mission: 'タスク管理アプリを作成してください。'}));
    assert.equal(s.status, 'failed', damage);
    assert.equal(s.report?.observer.stop, 'evidence', damage);
    assert.equal(s.report?.observer.fixed.total, 0);
    assert.deepEqual(s.report?.manager.outputs, []);
    assert.match(s.report?.summary ?? '', /検査記録/);
    assert.ok(!r.read(s.id).events.some(e => e.type === 'complete'));
  }
});

test('成果物の保存エラーで添付・イベント・連番を巻き戻し、同じ連番を再利用できます', t => {
  const runtime = new Runtime({dir: ':memory:'});
  t.after(() => runtime.close());
  const run = createRun(runtime.preview(), 'save-test', Date.now());
  runtime.record(run, 'initial', '初回', {}, {'spec.json': '{}'});
  const inputs = prepareAttachments([{name: 'memo.txt', data: Buffer.from('memo').toString('base64')}]);
  assert.throws(
    () =>
      runtime.record(run, 'duplicate', '保存失敗', {}, {'partial.txt': 'incomplete', 'spec.json': 'duplicate'}, inputs),
    /UNIQUE/
  );
  assert.equal(run.seq, 1);
  assert.deepEqual(runtime.inputs(run.id), []);
  assert.deepEqual(runtime.files(run.id, 1, 1), {'spec.json': '{}'});
  runtime.record(run, 'retry', '保存再試行', {}, {'complete.txt': 'saved'}, inputs);
  assert.deepEqual(
    runtime.read(run.id).events.map(e => [e.seq, e.type]),
    [
      [1, 'initial'],
      [2, 'retry']
    ]
  );
  assert.deepEqual(runtime.inputs(run.id), inputs);
});

test('画像はバイナリのまま保存し、エージェントが参照するテキストから除外します', t => {
  const runtime = new Runtime({dir: ':memory:'});
  t.after(() => runtime.close());
  const run = createRun(runtime.preview(), 'image-test', Date.now());
  const png = new Uint8Array([137, 80, 78, 71, 0, 255]);
  runtime.record(run, 'evidence', '検証記録', {}, {'answer.md': '報告', 'preview.png': png});
  assert.deepEqual(runtime.files(run.id, 1, 1), {'answer.md': '報告', 'preview.png': png});
  assert.deepEqual(runtime.textFiles(run.id, 1, 1), {'answer.md': '報告'});
  assert.deepEqual(runtime.files(run.id, 1, 2), {'answer.md': '報告'});
});
