import assert from 'node:assert/strict';
import test from 'node:test';
import {prepareAttachments} from '../../src/planning/attachments.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {createRun} from '../../src/runtime/state.ts';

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
