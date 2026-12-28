import assert from 'node:assert/strict';
import test from 'node:test';
import {openAIModels} from '../../src/models/catalog.ts';
import {parseDocument} from '../../src/reporting/document-design.ts';
import {exportSnapshot} from '../../src/reporting/report-files.ts';
import {markdown} from '../../src/reporting/report-export.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {authoredDocument} from '../../src/shared/report-layout.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const counts = 'A=120件、B=200件';
const amounts = '総量 480 kg、個数 120 個';
const base = {heading: '検査結果', sources: ['answer']};
const summary = '記録を照合しました。';
const text = (body: string) => ({...base, kind: 'text', body});
const design = (section: object, extra = {}) =>
  JSON.stringify({title: '検査結果', summary, sections: [section], ...extra});
const parse = (section: object, excerpt = counts, extra = {}) =>
  parseDocument(design(section, extra), [
    {id: 'answer', label: '記録', excerpt},
    {id: 'research-1', label: '別の資料', excerpt: 'A=200件、個数 60 個'}
  ]);

test('同じ抜粋の値でも対象が異なる引用は本文・表・見出し・要約に使いません', () => {
  assert.ok(parse(text('A は １２０ 件、B は200件です。')));
  assert.ok(parse(text('A=120件')));
  assert.ok(parse(text('試験資料では方式Aが10秒、方式Bが20秒です。'), '方式A 10 秒、方式B 20 秒'));
  assert.equal(parse(text('試験資料では方式Aが20秒です。'), '方式A 10 秒、方式B 20 秒'), undefined);
  assert.ok(parse(text('「A」は120件、B (200件)')));
  assert.ok(parse(text('Aの値は120件、200件 (B)')));
  assert.ok(parse(text('A=-20件、B=120件'), 'A=−20件、B=120件'));
  assert.ok(parse(text('A=$120'), 'A=$120、B=$200'));
  assert.ok(parse(text('合計 1,234店舗'), '合計 １２３４ 店舗'));
  const table = {
    ...base,
    kind: 'table',
    columns: ['対象', '件数'],
    rows: [
      ['A', '120件'],
      ['B', '200件']
    ]
  };
  assert.ok(parse(table));
  for (const section of [
    text('A=200件'),
    text('B は 120件です。'),
    text('A=201件'),
    text('C=120件'),
    text('C 120件'),
    text('A 200件'),
    text('A (200件)'),
    text('200件 (A)'),
    text('Aの200件'),
    text('A→200件'),
    text('「A」は200件'),
    text('A=200'),
    text('A=120件/箱'),
    {...text('結果です。'), heading: 'A=200件'},
    {...base, kind: 'list', items: ['B=120件']},
    {...base, kind: 'flow', items: ['確認', 'A=200件']},
    {...base, heading: 'A', kind: 'list', items: ['200件']},
    {...base, heading: 'A', kind: 'flow', items: ['確認', '200件']},
    {...table, rows: [['A', '200件']]},
    {...table, rows: [['A', '200']]},
    {...table, rows: [['C', '200件']]},
    {...table, columns: ['A', 'B'], rows: [['200件', '120件']]}
  ])
    assert.equal(parse(section), undefined, JSON.stringify(section));
  assert.equal(parse(text('A=120件'), counts, {title: 'A=200件'}), undefined);
  assert.equal(parse(text('A=120件'), counts, {summary: 'B=120件'}), undefined);
  assert.equal(parse(text('集計 234 店舗'), '集計 123 店舗'), undefined);
  assert.equal(parse(text('A=$200'), 'A=$120、B=$200'), undefined);
  assert.equal(parse(text('A=1億2000万件'), 'A=1億件、B=1億2000万件'), undefined);
  assert.equal(parse(text('A=20件'), 'A=-20件、B=20件'), undefined);
  const chart = {
    ...base,
    kind: 'chart',
    unit: '件',
    items: [
      {name: 'A', value: '200', source: 'answer', quote: 'A=200件'},
      {name: 'B', value: '120', source: 'answer', quote: 'B=120件'}
    ]
  };
  assert.ok(parse(chart, 'A=200件、B=120件'));
  assert.equal(parse(chart, 'AA=200件、B=120件'), undefined);
});

test('グラフは倍率や分母も含めて出典と同じ単位に限ります', () => {
  for (const [full, part] of [
    ['億円', '円'],
    ['万円', '万'],
    ['kg', 'g'],
    ['kgf', 'kg'],
    ['kg/個', 'kg'],
    ['時間', '時'],
    ['人日', '人'],
    ['ポイント', 'ポイ']
  ]) {
    const items = [
      {name: 'A', value: '120', source: 'answer', quote: 'A=120' + full},
      {name: 'B', value: '200', source: 'answer', quote: 'B=200' + full}
    ];
    const excerpt = items.map(i => i.quote).join('、');
    const chart = {...base, kind: 'chart', unit: full, items};
    assert.ok(parse(chart, excerpt), full);
    assert.ok(parse(chart, items.map(i => i.quote).join(' ')), full);
    assert.equal(parse({...chart, unit: part}, excerpt), undefined, part);
    const truncated = items.map(item => ({...item, quote: item.quote.replace(full, part)}));
    assert.equal(parse({...chart, unit: part, items: truncated}, excerpt), undefined, part);
  }
  for (const kind of ['list', 'flow']) assert.ok(parse({...base, kind, heading: 'A', items: ['確認', '120件']}));
  const money = [
    {name: 'A', value: '120', source: 'answer', quote: 'A=$120'},
    {name: 'B', value: '200', source: 'answer', quote: 'B=$200'}
  ];
  assert.ok(parse({...base, kind: 'chart', unit: '$', items: money}, 'A=$120、B=$200'));
});

test('単位あたりの値を原資料の二量から検算し、丸め・単位・曖昧さを検出します', () => {
  const sales = '総売上 133,212 億円、期末 56,659 店舗';
  const amount = '約 2.35 億円／店';
  const measured = parse(text(amount), sales)?.sections[0];
  assert.ok(measured?.kind === 'text');
  assert.match(measured.body, /2\.35/);
  assert.match(measured.body, /133,212.*÷.*56,659/);
  assert.ok(parse(text('4 kg/個'), amounts));
  assert.ok(parse(text('約0.13 kg/個'), '総量 1kg、個数 8個'));
  assert.ok(parse(text('約-0.13 kg/個'), '変化 -1kg、個数 8個'));
  const precise = parse(text('2.34567 kg/個'), '合計 4.69134 kg、個数 2個');
  assert.match(JSON.stringify(precise), /4\.69134/);
  for (const [body, excerpt] of [
    ['約2.36億円/店', sales],
    ['2.35億円/店', sales],
    ['約2.35万円/店', sales],
    ['約2.35億円/人', sales],
    ['約4kg/個', '総量 480 kg、個数 0 個'],
    ['約4kg/個', amounts + '、予備 2 個'],
    ['4kg/個', '総量 480 kg'],
    ['約0.12kg/個', '総量 1kg、個数 8個'],
    ['推定値は約4kg/個です。', amounts],
    ['架空=4kg/個', amounts]
  ])
    assert.equal(parse(text(body), excerpt), undefined, body);
});

const calculation = {...base, kind: 'calculation', op: '+', inputs: ['A=120件', 'B=200件'], body: '320件'};

test('計算に使う数量は抜粋中の単位の途中で切りません', () => {
  for (const [unit, prefix] of [
    ['人日', '人'],
    ['kgf', 'kg'],
    ['kg·m', 'kg'],
    ['kg²', 'kg'],
    ['時間', '時'],
    ['kg/個', 'kg'],
    ['kg／台', 'kg']
  ]) {
    const inputs = ['工数A=120' + prefix, '工数B=200' + prefix];
    const add = {...calculation, inputs, body: '320' + prefix};
    assert.ok(parse(add, inputs.join('、')), prefix);
    const source = '工数A=120' + unit + '、工数B=200' + unit;
    assert.equal(parse(add, source), undefined, unit);
    assert.equal(parse(text(inputs[0]), source), undefined, unit);
  }
  assert.equal(parse(text('4人/個'), '総量 480人日、個数 120個'), undefined);
  assert.equal(parse(text('4kg/人'), '総量 480kg、個数 120人日'), undefined);
  assert.ok(parse(text('工数A=120人日です。'), '工数A=120人日'));
  assert.ok(parse(text('Aは120件あります。')));
  const add = {...calculation, inputs: ['A=120人', 'B=200人'], body: '320人'};
  assert.equal(parse(add, 'A=120人日、A は120人、B=200人'), undefined);
  assert.ok(parse(add, 'A=120人日、A=120人、B=200人'));
});

test('概数を含む演算は入力と結果・要約に概数であることを残します', () => {
  for (const inputs of [
    ['総量 約480kg', '個数 120個'],
    ['総量 480kg', '個数 約120個'],
    ['総量 約480kg', '個数 約120個']
  ]) {
    const source = inputs.join('、');
    for (const section of [text('4kg/個'), {...calculation, op: '/', inputs, body: '4kg/個'}]) {
      assert.equal(parse(section, source), undefined);
      const marked = {...section, body: '約4kg/個'};
      assert.equal(parse(marked, source, {summary: '比率は4kg/個です。'}), undefined);
      const verified = parse(marked, source, {summary: '比率は約4kg/個です。'})?.sections[0];
      assert.ok(verified?.kind === 'text');
      assert.equal(verified.body, '算出値 約4kg/個 (' + inputs.join(' ÷ ') + ')');
    }
  }
  const inputs = ['A=約120件', 'B=200件'];
  assert.equal(parse({...calculation, inputs}, inputs.join('、')), undefined);
  assert.ok(parse({...calculation, inputs, body: '約320件'}, inputs.join('、')));
  assert.equal(parse(text('A=120件'), inputs.join('、')), undefined);
  assert.ok(parse(text('A=約120件'), inputs.join('、')));
});

test('要約・題名は検算済みの結果を参照でき、結果を別の入力や引用には流用できません', () => {
  const title = '合計320件';
  const summary = 'A=120件、B=200件で合計は320件です。';
  const result = parse(calculation, counts, {title, summary});
  assert.equal(result?.title, title);
  assert.equal(result?.summary, summary);
  assert.ok(parse({...calculation, op: '-', body: '-80件'}, counts, {summary: '差は-80件です。'}));
  for (const summary of ['A=320件', '差は320件', '合計は321件', '合計320人', '合計は320件、A=200件', '合計320件 (A)'])
    assert.equal(parse(calculation, counts, {summary}), undefined, summary);
  assert.equal(parse({...calculation, body: '321件'}, counts, {title}), undefined);
  const ratio = text('約0.13kg/個');
  const source = '総量 1kg、個数 8個';
  assert.ok(parse(ratio, source, {summary: '比率は約0.13kg/個です。'}));
  assert.equal(parse(ratio, source, {summary: '比率は0.13kg/個です。'}), undefined);
  const estimate = {...calculation, assumption: '二つの記録に重複がない'};
  assert.ok(parse(estimate, counts, {summary: '推定値は320件です。'}));
  assert.equal(parse(estimate, counts, {summary: '合計は320件です。'}), undefined);
  const reused = {...calculation, inputs: ['合計320件', 'B=200件'], body: '520件'};
  for (const extra of [reused, text('合計320件')]) {
    for (const sections of [
      [calculation, extra],
      [extra, calculation]
    ])
      assert.equal(parse(calculation, counts, {sections}), undefined);
  }
});

test('計算の入力は節の原文と照合し、推定の前提は結果と一緒に残します', () => {
  assert.ok(parse(calculation));
  assert.equal(parse({...calculation, heading: 'A'}), undefined);
  assert.ok(parse({...calculation, op: '-', body: '-80件'}));
  const estimate = {
    ...calculation,
    op: '/',
    inputs: ['総量 480 kg', '個数 120 個'],
    body: '4 kg/個',
    assumption: '各個体の重さが等しい'
  };
  const section = parse(estimate, amounts)?.sections[0];
  assert.ok(section?.kind === 'text');
  assert.match(section.body, /推定/);
  assert.match(section.body, /各個体の重さが等しい/);
  assert.match(section.body, /480.*÷.*120/);
  assert.equal(parse({...estimate, op: undefined}, amounts), undefined);
  assert.equal(parse({...estimate, op: undefined, inputs: undefined}, amounts), undefined);
  assert.equal(parse({...estimate, heading: '推定値', assumption: undefined}, amounts), undefined);
  for (const change of [
    {op: 'eval'},
    {body: '321件'},
    {body: '320人'},
    {inputs: ['A=200件', 'B=120件']},
    {inputs: ['A=120件', 'A=120件'], body: '240件'},
    {inputs: ['A=120件', 'B=200人']},
    {inputs: ['A=120件', 'B=200件', 'A=120件']},
    {assumption: ''},
    {assumption: null},
    {assumption: 'なし'},
    {assumption: '追加で900件'},
    {assumption: 'https://example.invalid'}
  ])
    assert.equal(parse({...calculation, ...change}), undefined, JSON.stringify(change));
});

test('確定した引用・導出値・前提付き推定だけが報告書と書き出しに残ります', async t => {
  for (const [excerpt, section, pattern] of [
    [counts, text('A=120件'), /A=120件/],
    [counts, text('A=200件'), null],
    ['工数A=120人日、工数B=200人日', {...calculation, inputs: ['工数A=120人', '工数B=200人'], body: '320人'}, null],
    ['総量 約480kg、個数 120個', text('4kg/個'), null],
    ['総量 約480kg、個数 120個', text('約4kg/個'), /約4kg\/個 \(総量 約480kg ÷ 個数 120個\)/],
    ['総売上 133,212 億円、期末 56,659 店舗', text('約 2.35 億円／店'), /2\.35/],
    [amounts, text('約5kg/個'), null],
    [amounts, text('個数が変わらないと仮定した推定値は約4kg/個です。'), /個数が変わらない/],
    [amounts, text('推定値は約4kg/個です。'), null],
    [counts, calculation, /合計は320件です/],
    [counts, {...calculation, body: '321件'}, null]
  ] as const) {
    const sections = [{heading: '記録', body: excerpt}];
    const {provider, chats} = await fakeProvider(undefined, {
      T1: {title: '確認', summary, points: ['集計結果を確認します。']},
      T2: {sections},
      T3: {points: ['件数を確認します。']},
      T4: {title: '成果', summary, sections},
      REPORTER: {
        note: '記録を参照してください。',
        document: design(section, section === calculation ? {summary: '合計は320件です。'} : {})
      }
    });
    const r = new Runtime({dir: ':memory:', provider});
    t.after(() => r.close());
    const s = await r.wait(
      r.start({
        mission: '確認結果を簡潔に説明してください。',
        languageRoles: true,
        budget: 1000000,
        iterations: 1,
        allowJoins: false
      })
    );
    assert.equal(s.status, 'completed');
    const calls = chats.filter(c => c.task === 'REPORTER');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].prompt.includes(excerpt));
    assert.match(calls[0].prompt, /calculation.*inputs.*assumption/);
    const {report, files} = expectValue(exportSnapshot(r.db, s.id));
    const doc = authoredDocument(report);
    const md = markdown(report, files);
    assert.equal(!!doc, !!pattern, section.body);
    if (pattern) {
      assert.match(md, pattern);
      assert.match(JSON.stringify(doc), pattern);
    } else {
      assert.ok(!md.includes(section.body));
      assert.ok(!JSON.stringify(r.read(s.id)).includes(section.body));
    }
    assert.ok(r.textFiles(s.id, s.rev, s.iteration)['answer.md'].includes(excerpt));
    assert.ok(s.cost <= s.plan.config.budget && !s.reserved);
  }
});

test('誤った数量が所見・監査・書き出しに残らず、正しい本文は保持されます', async t => {
  for (const [note, body, compact] of [
    ['A=200件', 'A=120件', false],
    ['A=200件', 'A=200件', false],
    ['A=200件', 'A=120件', true],
    ['合計9万', 'A=120件', false],
    ['確認結果はA=120件です。', 'A=120件', false]
  ] as const) {
    const sections = [{heading: '記録', body: counts}];
    const {provider, chats} = await fakeProvider(undefined, {
      T1: {title: '確認', summary, points: ['集計結果を確認します。']},
      T2: {sections},
      T3: {points: ['件数を確認します。']},
      T4: {title: '成果', summary, sections},
      REPORTER: {note, document: design(text(body))}
    });
    provider.catalog.models = [...openAIModels];
    const r = new Runtime({dir: ':memory:', provider});
    t.after(() => r.close());
    const s = await r.wait(
      r.start({
        mission: '確認結果を簡潔に説明してください。',
        languageRoles: true,
        budget: compact ? 1100000 : 3000000,
        iterations: 1,
        allowJoins: false
      })
    );
    const calls = chats.filter(c => c.task === 'REPORTER');
    assert.equal(calls.length, 1);
    assert.equal(!!calls[0].schema.properties.document, !compact);
    const {report, files} = expectValue(exportSnapshot(r.db, s.id));
    assert.equal(!!authoredDocument(report), !compact && body === 'A=120件');
    const correct = note.includes('120件');
    assert.equal(markdown(report, files).includes(note), correct);
    const event = expectValue(r.read(s.id).events.find(e => e.type === 'role_opinion' && e.role === 'Reporter'));
    assert.equal(JSON.stringify(event).includes(note), correct);
    assert.equal(s.reserved, 0);
  }
});
