import assert from 'node:assert/strict';
import test from 'node:test';
import type {Runner} from '../../src/contracts/index.ts';
import {markdown, reportDocument} from '../../src/reporting/report-export.ts';
import {exportSnapshot} from '../../src/reporting/report-files.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

test('画像は同一仕様・同一反復の確定版に限り、過去の確認画像を転用しません', async t => {
  let count = 0;
  const runner: Runner = async (_files, _features, _signal, capture) => {
    assert.ok(capture);
    if (!count++) capture(png);
    return [{name: '優先度を保持', ok: count > 1, target: 'T3'}];
  };
  const {provider} = await fakeProvider();
  const r = new Runtime({dir: ':memory:', runner, provider});
  t.after(() => r.close());
  const s = await r.wait(r.start({mission: 'タスク管理アプリ。追加査読は不要です。'}));
  assert.equal(s.status, 'completed');
  assert.equal(s.iteration, 2);
  assert.ok(r.files(s.id, 1, 1)['preview.png']);
  assert.equal(r.files(s.id, 1, 2)['preview.png'], undefined);
  const checkpoints = r.read(s.id).events.filter(e => e.report);
  for (const {seq} of checkpoints) {
    const {report, files} = expectValue(exportSnapshot(r.db, s.id, seq));
    assert.ok(report.brief);
    assert.equal(report.brief.preview, false);
    assert.equal(files['preview.png'], undefined);
    assert.ok(!markdown(report, files).includes('[friday-screen]'));
  }
  const copy = structuredClone(s.report);
  assert.ok(copy?.brief);
  copy.brief.preview = true;
  assert.ok(!markdown(copy, {'preview.png': '<svg></svg>'}).includes('[friday-screen]'));
  assert.ok(markdown(copy, {'preview.png': png}, {relative: true}).includes('[friday-screen]: ./preview.png'));
  r.deleteRun(s.id);
  assert.equal(exportSnapshot(r.db, s.id), undefined);
});

test('Markdown と印刷の調査結果は検査済みの出典だけをリンクにし、記載中の命令や画像を展開しません', async t => {
  const r = new Runtime({dir: ':memory:'});
  t.after(() => r.close());
  const s = await r.wait(r.start({mission: 'Web 検索で公開情報を調べてください。'}));
  assert.equal(s.status, 'completed');
  const {report, files} = expectValue(exportSnapshot(r.db, s.id));
  report.live = true;
  const research = report.manager.researchFiles[0].name;
  files[research] = JSON.stringify({
    text: '<script>evil()</script>\n![remote](https://images.invalid) | # 見出し',
    citations: [
      {url: 'javascript:void(0)'},
      {url: 'https://user:pw@example.org'},
      {url: 'https://example.org/ref', title: 'A|B'}
    ]
  });
  const doc = reportDocument(report, files);
  const citations = doc.sections.flatMap(s => s.blocks).filter(b => b.kind === 'citation');
  assert.deepEqual(
    citations.map(c => c.url),
    ['https://example.org/ref']
  );
  const md = markdown(report, files);
  assert.ok(md.includes('A\\|B'));
  assert.ok(md.includes('\\!\\[remote\\]'));
  assert.ok(md.includes('[friday-chart]: data:image/svg+xml;base64,'));
  assert.doesNotMatch(md, /<script>|javascript:|user:pw|!\[remote\]/);
});

test('旧版の履歴でも選択した時点までのグラフだけを復元して監査原本を保持します', async t => {
  const r = new Runtime({dir: ':memory:', runner: async () => [{name: '表示', ok: true, target: 'T2'}]});
  t.after(() => r.close());
  const s = await r.wait(r.start({mission: 'タスク管理アプリ。追加査読は不要です。', fault: false}));
  const event = r.read(s.id).events.find(e => e.type === 'usage');
  r.db.prepare("UPDATE events SET data=json_remove(data,'$.report.metrics') WHERE run=?").run(s.id);
  assert.ok(event);
  const {report: partial} = expectValue(exportSnapshot(r.db, s.id, event.seq));
  assert.deepEqual(partial.metrics.costs, [[event.seq, event.total]]);
  assert.deepEqual(partial.metrics.tests, []);
  const {report: full} = expectValue(exportSnapshot(r.db, s.id));
  assert.ok(s.report);
  assert.deepEqual(full.metrics, s.report.metrics);
  assert.ok(!expectValue(r.report(s.id, s.seq)).metrics);
  assert.ok(!expectValue(r.read(s.id).events.find(e => e.seq === event.seq)?.report).metrics);
});
