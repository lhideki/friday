import assert from 'node:assert/strict';
import test from 'node:test';
import {parseDocument} from '../../src/reporting/document-design.ts';
import {markdown, reportDocument} from '../../src/reporting/report-export.ts';
import {exportSnapshot} from '../../src/reporting/report-files.ts';
import {reportPdf} from '../../src/reporting/report-pdf.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {authoredDocument} from '../../src/shared/report-layout.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider, searchResponse} from '../fixtures/research-fixture.ts';

const source = [{id: 'research-1', label: '資料', excerpt: 'A は短い。B は長い。A 10 秒。B 20 秒。'}];
const authored = {
  title: '選択肢の比較',
  summary: '特徴の違いを確認しました。',
  sections: [
    {
      heading: '比較',
      kind: 'table',
      sources: ['research-1'],
      columns: ['対象', '特徴'],
      rows: [
        ['A', '短い'],
        ['B', '長い']
      ]
    },
    {heading: '確認の手順', kind: 'flow', sources: ['research-1'], items: ['前提を確認します。', '差を確認します。']},
    {heading: '判断', kind: 'text', sources: ['research-1'], body: '前提に応じて判断してください。'}
  ]
};

test('報告書の構造は選択可能な根拠と安全な表現だけを受け入れます', () => {
  assert.deepEqual(parseDocument(JSON.stringify(authored), source), authored);
  for (const section of [
    {...authored.sections[0], sources: ['unknown']},
    {...authored.sections[0], rows: [['A']]},
    {heading: '画像', sources: ['research-1'], kind: 'asset', asset: 'https://example.org/image'},
    {heading: '表', sources: ['research-1'], kind: 'chart', items: [123]},
    {heading: '流れ', sources: ['research-1'], kind: 'flow', items: ['一段だけ']}
  ]) {
    assert.equal(parseDocument(JSON.stringify({...authored, sections: [section]}), source), undefined);
  }
  assert.equal(parseDocument('invalid', source), undefined);
  assert.equal(parseDocument(JSON.stringify(authored), []), undefined);
});

test('比較グラフは出典の明示値のみを採用し、根拠のない数値を拒否します', () => {
  const chart = {
    heading: '所要時間',
    kind: 'chart',
    sources: ['research-1'],
    unit: '秒',
    items: [
      {name: 'A', value: '10', source: 'research-1', quote: 'A 10 秒'},
      {name: 'B', value: '20', source: 'research-1', quote: 'B 20 秒'}
    ]
  };
  const document = {...authored, sections: [chart]};
  assert.deepEqual(parseDocument(JSON.stringify(document), source)?.sections[0], {
    heading: '所要時間',
    kind: 'chart',
    sources: ['research-1'],
    unit: '秒',
    items: [
      {name: 'A', value: 10, source: 'research-1'},
      {name: 'B', value: 20, source: 'research-1'}
    ]
  });
  chart.items[0].value = '100';
  assert.equal(parseDocument(JSON.stringify(document), source), undefined);
});

test('報告書の数値と単位はその節の出典と照合し、別の資料や桁の一部を根拠にしません', () => {
  const evidence = [
    {id: 'answer', label: '成果物本文', excerpt: '記録は１２，３４５ 件、差は−2.5％、$321.00 です。[7]'},
    ...source
  ];
  const section = {heading: '比較', kind: 'text', sources: ['answer'], body: '記録は12,345件、差は-2.5%です。'};
  const doc = {...authored, summary: '12345件を確認しました。', sections: [section]};
  const parse = (data: object) => parseDocument(JSON.stringify(data), evidence);
  assert.deepEqual(parse(doc), doc);
  assert.equal(parse({...doc, title: '確認済みの99件'}), undefined);
  assert.equal(parse({...doc, summary: '所要時間は10秒です。'}), undefined);
  for (const body of ['345件', '12345人', '2.5%', '10秒', '98,765件', '架空の差額は-$321.00です。', '$321.01']) {
    assert.equal(parse({...doc, sections: [{...section, body}]}), undefined, body);
  }
  for (const extra of [
    {heading: '10秒'},
    {kind: 'list', items: ['10秒']},
    {kind: 'flow', items: ['確認', '10秒']},
    {kind: 'table', columns: ['集計', '件数'], rows: [['実測値', '98765']]},
    {kind: 'table', columns: ['集計', '件数'], rows: [['実測値', '7']]},
    {kind: 'table', columns: ['対象', '10秒'], rows: [['A', '短い']]}
  ])
    assert.equal(parse({...doc, sections: [{...section, ...extra}, ...authored.sections]}), undefined);
  assert.ok(parse({...doc, sections: [section, {...section, body: '10秒', sources: ['research-1']}]}));
});

test('万や億を伴う数量を分割せず、倍率を保ったまま根拠と照合します', () => {
  const parse = (body: string, excerpt = '件数は120件です。') =>
    parseDocument(
      JSON.stringify({...authored, sections: [{heading: '記録', kind: 'text', sources: ['answer'], body}]}),
      [{id: 'answer', label: '本文', excerpt}]
    );
  for (const value of ['9万件', '9 万 件', '1億件', '2.5万人', '9兆個', '9万ドル', '8千万件', '10万', '120万件']) {
    assert.equal(parse('件数は' + value + 'です。'), undefined, value);
  }
  assert.ok(parse('1億2000万件', '１億２，０００万 件'));
  assert.ok(parse('3.5万円', '3.5 万円'));
  assert.equal(parse('2000万件', '1億2000万件'), undefined);
  assert.equal(parse('3.5億円', '3.5万円'), undefined);
});

test('裏付けのない測定値を含む報告書は再生成せず、履歴と書き出しに元の成果を残します', async t => {
  const sections = [{heading: '観測結果', body: '確認できた件数は120件です。'}];
  const document = {
    title: '結果の概要',
    summary: '記録を確認しました。',
    sections: [{heading: '観測結果', kind: 'text', body: '確認できた件数は98,765件です。', sources: ['answer']}]
  };
  const {provider, chats} = await fakeProvider(undefined, {
    T1: {title: '確認', summary: '集計の範囲です。', points: ['件数を確認します。']},
    T2: {sections},
    T3: {points: ['件数を確認しました。']},
    T4: {title: '確認結果', summary: '記録を要約しました。', sections},
    REPORTER: {note: '元の記録も参照してください。', document: JSON.stringify(document)}
  });
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const s = await r.wait(
    r.start({mission: '確認結果を簡潔に説明してください。', languageRoles: true, budget: 1000000, iterations: 1})
  );
  assert.equal(s.status, 'completed');
  assert.equal(chats.filter(c => c.task === 'REPORTER').length, 1);
  assert.match(expectValue(chats.find(c => c.task === 'REPORTER')).prompt, /120件/);
  const snapshot = expectValue(exportSnapshot(r.db, s.id));
  assert.equal(authoredDocument(snapshot.report), undefined);
  const text = markdown(snapshot.report, snapshot.files);
  assert.match(text, /120件/);
  assert.doesNotMatch(text + JSON.stringify(r.read(s.id)), /98,765/);
  assert.ok(s.cost > 0 && s.reserved === 0);
});

test('調査の確定結果から Reporter が構成した報告書が Markdown・PDF・履歴に残ります', async t => {
  const {provider, chats, searches} = await fakeProvider(
    () => {
      const reply = searchResponse();
      const message = reply.output[1].content![0];
      message.text = 'A は短い。B は長い。[1]';
      message.annotations![0].start_index = message.text.indexOf('[');
      message.annotations![0].end_index = message.text.length;
      return reply;
    },
    {REPORTER: {note: '比較と確認事項をまとめました。', document: JSON.stringify(authored)}}
  );
  const runtime = new Runtime({dir: ':memory:', provider});
  t.after(() => runtime.close());
  const s = await runtime.wait(
    runtime.start({
      mission: '公開資料を Web 検索して要点を調査',
      languageRoles: true,
      budget: 1000000,
      iterations: 1
    })
  );
  assert.equal(s.status, 'completed', JSON.stringify(runtime.read(s.id).events.map(e => [e.type, e.task, e.text])));
  const call = expectValue(chats.find(c => c.task === 'REPORTER'));
  assert.match(call.prompt, /A は短い。B は長い。/);
  assert.match(call.prompt, /"id":"research-1"/);
  assert.equal(chats.filter(c => c.task === 'REPORTER').length, 1);
  assert.equal(searches.length, s.plan.searches);
  const snapshot = expectValue(exportSnapshot(runtime.db, s.id));
  assert.deepEqual(authoredDocument(snapshot.report), authored);
  const doc = reportDocument(snapshot.report, snapshot.files);
  assert.equal(doc.title, authored.title);
  assert.deepEqual(
    doc.sections.slice(0, 4).map(s => s.heading),
    ['報告の前提', '比較', '確認の手順', '判断']
  );
  assert.ok(doc.sections.some(s => s.id === 'research'));
  assert.ok(doc.sections.some(s => s.id === 'checks'));
  const md = markdown(snapshot.report, snapshot.files);
  assert.match(md, /\| A \| 短い \|/);
  assert.match(md, /1\. 前提を確認します。/);
  assert.match(md, /https:\/\/example.com\/source/);
  assert.equal(authoredDocument({...snapshot.report, status: 'failed'}), undefined);
  assert.equal(authoredDocument({...snapshot.report, iteration: snapshot.report.iteration + 1}), undefined);
  assert.ok(s.cost <= s.plan.config.budget);
  assert.equal(s.reserved, 0);
  const pdf = await reportPdf(snapshot.report, snapshot.files);
  assert.equal(Buffer.from(pdf).subarray(0, 4).toString(), '%PDF');
});
