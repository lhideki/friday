import assert from 'node:assert/strict';
import test from 'node:test';
import type {Answer} from '../../src/contracts/index.ts';
import {answerLayout, reportLayout} from '../../src/shared/report-layout.ts';
import {Runtime} from '../../src/runtime/runtime.ts';

test('構造化された実測値・変換表・文章から必要な表示だけを選択します', () => {
  const prose: Answer = {title: '結果', summary: '概要', sections: [{heading: '詳細', body: '本文'}]};
  const table = {
    columns: ['名前', '件数'],
    rows: [
      ['A', '2'],
      ['B', '1']
    ]
  };
  const preview = {columns: ['名前'], rows: [['A'], ['B']], count: 2};
  const comparison = {
    title: '件数',
    items: [
      {name: 'A', value: 2},
      {name: 'B', value: 1}
    ]
  };
  assert.deepEqual(answerLayout(prose), ['prose']);
  assert.deepEqual(answerLayout({...prose, table, preview, comparison}), ['comparison', 'table', 'preview', 'prose']);
  assert.deepEqual(answerLayout({...prose, preview, convert: true, comparison}), ['preview', 'prose']);
  assert.deepEqual(answerLayout({...prose, tableBody: true, preview}), ['preview']);
  assert.deepEqual(answerLayout({...prose, table, comparison: {...comparison, scale: 1}}), ['table', 'prose']);
});
test('未確定の報告では成果物より未確認事項と検査結果を優先します', async t => {
  const runtime = new Runtime({dir: ':memory:', pace: 0});
  t.after(() => runtime.close());
  const state = await runtime.wait(runtime.start({mission: '説明文を作成してください。', iterations: 1}));
  assert.ok(state.report);
  const pending = {...state.report, status: 'paused', doubts: ['未確認']};
  assert.equal(reportLayout(pending).kind, 'status');
  assert.deepEqual(reportLayout(pending).parts.slice(0, 2), ['notes', 'checks']);
  assert.ok(state.report.brief);
  assert.equal(
    reportLayout({
      ...state.report,
      status: 'completed',
      doubts: [],
      brief: {...state.report.brief, preview: false, answer: true, kind: 'document'}
    }).kind,
    'document'
  );
});

test('表、集計グラフ、画像が同じ報告にあっても全て保持し、合格版の画像を現在の版と混同しません', async t => {
  const runtime = new Runtime({dir: ':memory:', pace: 0});
  t.after(() => runtime.close());
  const state = await runtime.wait(runtime.start({mission: '公開情報を調べてください。', iterations: 1}));
  assert.ok(state.report?.brief);
  const report = {
    ...state.report,
    status: 'completed',
    doubts: [],
    brief: {...state.report.brief, answer: true, preview: true, kind: 'analysis'}
  };
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  );
  const answer: Answer = {
    title: '混合結果',
    summary: '確認済みの集計値',
    sections: [{heading: '結果', body: '確認結果は 2 件です。'}],
    table: {columns: ['名前', '件数'], rows: [['A', '2']]},
    preview: {columns: ['名前'], rows: [['A']], count: 1},
    comparison: {title: '件数', items: [{name: 'A', value: 2}]}
  };
  const files = {'preview.png': png, 'answer.json': JSON.stringify(answer)};
  const {reportDocument} = await import('../../src/reporting/report-export.ts');
  const doc = reportDocument(report, files);
  assert.equal(doc.layout, 'data');
  assert.ok(
    doc.sections.findIndex(section => section.id === 'data') <
      doc.sections.findIndex(section => section.id === 'screen')
  );
  const tables = doc.sections.flatMap(section => section.blocks).filter(block => block.kind === 'table');
  assert.ok(tables.some(table => JSON.stringify(table.rows) === JSON.stringify(answer.table!.rows)));
  assert.ok(tables.some(table => JSON.stringify(table.rows) === JSON.stringify(answer.preview!.rows)));
  assert.ok(
    doc.sections.some(section => section.id === 'screen' && section.blocks.some(block => block.kind === 'figure'))
  );
  assert.ok(
    doc.sections.some(section => section.id === 'data' && section.blocks.some(block => block.kind === 'figure'))
  );
  const failed = {
    ...report,
    status: 'failed',
    iteration: 2,
    doubts: ['反復 2 未確認'],
    retained: {format: 'file', kind: 'artifact', iteration: 1, source: report.seq - 1, text: '合格版', preview: true}
  };
  const saved = reportDocument(failed, files);
  assert.equal(saved.layout, 'status');
  assert.equal(saved.sections[0].id, 'notes');
  const screen = saved.sections.find(section => section.id === 'screen');
  assert.match(screen?.heading ?? '', /直前の合格版.*反復 1/);
  assert.ok(
    screen?.blocks.some(block => block.kind === 'figure' && block.caption.includes('現在の反復の成果物ではありません'))
  );
  assert.ok(!saved.sections.some(section => section.id === 'answer-body'));
});
