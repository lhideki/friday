import assert from 'node:assert/strict';
import test from 'node:test';
import type {Table} from '../../src/contracts/index.ts';
import {checkAggregate} from '../../src/tools/computation/aggregate-check.ts';
import {computationInput} from '../../src/tools/computation/planning.ts';
import {tableRequirements} from '../../src/tools/computation/result-table.ts';
import {prepareAttachments} from '../../src/planning/attachments.ts';
import {expectValue} from '../fixtures/assertions.ts';

const source = '番号,班,差分\nA,青,1.01\nB,赤,-1.01\nC,青,\nC,青,5\nD,赤,0\nB,赤,9\nE,青,0\n';
const mission =
  '添付表から班別の差分を集計してください。番号の重複は最初の行だけ残し、次に差分の空欄を除外します。' +
  '列は順に「班」「合計」「件数」「平均」「採用番号」「重複除外数」「欠損除外数」とします。' +
  '平均は小数第3位を四捨五入し小数第2位まで、採用番号は採用した番号を | で区切って列挙します。';
const columns = ['班', '合計', '件数', '平均', '採用番号', '重複除外数', '欠損除外数'];
const rows = [
  ['赤', '-1.01', '2', '-0.51', 'B|D', '1', '0'],
  ['青', '1.0100', '2', '0.51', 'E | A', '1', '1']
];
function request(text = mission, csv = source) {
  const attachments = prepareAttachments([{name: 'in.csv', data: Buffer.from(csv).toString('base64')}]);
  const resultTable = expectValue(tableRequirements(text));
  const data = computationInput(
    {kind: 'calculation', format: 'text', name: '表', goal: '集計', dynamic: true, resultTable},
    text,
    attachments
  );
  return {data, check: (table: Table) => checkAggregate(data, table, text)};
}

test('丸めの境界を正負とも十進で扱い、先に重複、次に欠損を除いて採用行まで照合します', () => {
  const data = request();
  const result = expectValue(data.check({columns, rows}));
  assert.equal(result.problem, undefined);
  assert.deepEqual(result.columns, [2, 3, 4, 5, 6, 7]);
  assert.equal(result.groups, 2);
  assert.doesNotMatch(JSON.stringify(result), /青|赤|番号|差分|1\.01/);
  for (const [i, bad, kind] of [
    [0, '赤', 'groups'],
    [1, '1.02', 'sum'],
    [2, '3', 'count'],
    [3, '0.50', 'mean'],
    [4, 'A|C', 'members'],
    [4, 'A|E|E', 'members'],
    [5, '0', 'duplicates'],
    [6, '0', 'missing']
  ] as const) {
    const altered = structuredClone(rows);
    altered[1][i] = bad;
    assert.equal(data.check({columns, rows: altered})?.problem, 'aggregate_' + kind);
  }
  assert.equal(data.check({columns, rows: rows.slice(0, 1)})?.problem, 'aggregate_groups');
});

test('除外条件が不明な依頼や複数の入力を、全行の独立検算に読み替えません', () => {
  for (const data of [
    request(mission.replace('最初の行だけ残し', '最後の行だけ残し')),
    request(mission.replace('空欄を除外します', '空欄を除外しません')),
    request(mission.replace('班別', '上位のみ班別')),
    request(mission.replace('差分を集計', '差分を集計し、特定の期間に限定')),
    request(mission.replace('差分を集計', '差分を集計し、10より大きい値を数えて')),
    request(mission.replace('差分を集計', '差分を集計し、値が正の行に限って')),
    request(mission.replace('班別', '担当班別')),
    request(mission.replace('最初の行だけ残し', '最初の行だけ残すとは限らず')),
    request(mission.replace('四捨五入し小数第2位まで', '四捨五入し小数第1位まで')),
    request(mission.replace('最初の行だけ残し、次に', '最初の行だけ残し、')),
    request(mission, source.replace('1.01', '未測定')),
    request(mission, source.replace('C,青,5', 'C,赤,5')),
    request(mission, source.replace('A,青,1.01', 'A,青,').replace('E,青,0', 'E,青,')),
    request(mission + '対象を前年に限定してください。')
  ])
    assert.equal(data.check({columns, rows}), undefined);
  const data = request();
  data.data.input!.tables.push(data.data.input!.tables[0]);
  assert.equal(data.check({columns, rows}), undefined);
});

test('独立に検算できた列だけを数え、丸めの指定がない平均は含めません', () => {
  const data = request(mission.split('平均は')[0]);
  assert.deepEqual(data.check({columns, rows})?.columns, [2, 3, 6, 7]);
});

test('入力の桁数の上限を保ち、正負の合計で繰り上がった桁も十進で比較します', () => {
  const mission = '添付表から班別の差分を集計してください。列は順に「班」「合計」「件数」とします。';
  const columns = ['班', '合計', '件数'];
  for (const sign of ['', '-']) {
    for (const [value, total] of [
      ['99999999999999999999', '199999999999999999998'],
      ['99999999999999999999.999999', '199999999999999999999.999998']
    ]) {
      const data = request(mission, '班,差分\n青,' + sign + value + '\n青,' + sign + value + '\n');
      const result = expectValue(data.check({columns, rows: [['青', sign + total, '2']]}));
      assert.equal(result.problem, undefined);
      const altered = sign + total.slice(0, -1) + '7';
      assert.equal(data.check({columns, rows: [['青', altered, '2']]})?.problem, 'aggregate_sum');
    }
  }
  const tooLong = request(mission, '班,差分\n青,100000000000000000000\n');
  assert.equal(tooLong.check({columns, rows: [['青', '1', '1']]}), undefined);
});

test('指定された桁の数と、数値だけでは区別できない末尾のゼロを確認します', () => {
  const data = request(mission, source.replace('1.01', '1.00'));
  const result = structuredClone(rows);
  result[1][1] = '1.0';
  result[1][3] = '0.50';
  assert.equal(data.check({columns, rows: result})?.problem, undefined);
  result[1][3] = '0.5';
  assert.equal(data.check({columns, rows: result})?.problem, 'aggregate_mean');
});

test('変換後の集計や未対応の指示を、変換前の値を基準に差し戻しません', () => {
  const base = '添付表から班別の差分を集計してください。';
  const schema = '列は順に「班」「合計」「件数」とします。';
  const csv = '班,差分\n青,-3\n青,2\n';
  const table = {columns: ['班', '合計', '件数'], rows: [['青', '5', '2']]};
  assert.equal(request(base + schema, csv).check(table)?.problem, 'aggregate_sum');
  for (const text of [
    '添付表から班別の差分を集計し、差分は絶対値にして合計してください。' + schema,
    '添付表の値を二乗してから班別の差分を集計してください。' + schema,
    '添付表から班別の差分を集計し、素数で割った余りを表示してください。' + schema,
    base + schema + '差分は絶対値に変換します。',
    base + schema + '正の値を対象としてください。',
    base + schema + '値は新しい単位で表示してください。'
  ])
    assert.equal(request(text, csv).check(table), undefined, text);
});

test('列指定以外の引用に変換や対象が隠れているときは、空欄を指示なしと見なしません', () => {
  const csv = '班,差分\n青,-3\n青,2\n';
  const base = '添付表から班別の差分を集計';
  const schema = '列は順に「班」、 「合計」「件数」とします。';
  const table = {columns: ['班', '合計', '件数'], rows: [['青', '5', '2']]};
  for (const text of [
    base + 'し、「絶対値」で計算してください。' + schema,
    base + 'し、「青だけ」とします。' + schema,
    base + 'します。' + schema + '"絶対値"で処理します。',
    base + 'します。' + schema + '`青だけ`とします。',
    base + 'します。' + schema + '『差分は絶対値で計算』してください。'
  ])
    assert.equal(request(text, csv).check(table), undefined, text);
  for (const message of ['してください。', 'します。'])
    assert.equal(request(base + message + schema, csv).check(table)?.problem, 'aggregate_sum');
});

test('列名の条件を単位と決めつけず、指示で確認できた単位だけを外して検算します', () => {
  const csv = '班,差分\n青,-3\n青,2\n赤,4\n';
  const base = '添付表から班別の差分を集計';
  const chart = 'し、班別の合計を個単位で比べる棒グラフを作成してください。';
  const rows = [
    ['青', '5', '2'],
    ['赤', '4', '1']
  ];
  for (const [unit, message] of [
    ['(絶対値)', 'してください。'],
    ['（正の値）', 'してください。'],
    ['(累計)', chart],
    ['(絶対値)(個)', chart]
  ]) {
    const columns = ['班', '合計' + unit, '件数'];
    const text = base + message + '列は順に「班」「合計' + unit + '」「件数」とします。';
    assert.equal(request(text, csv).check({columns, rows}), undefined, unit);
  }
  const columns = ['班', '合計(個)', '件数'];
  const text = base + chart + '列は順に「班」「合計(個)」「件数」とします。';
  const data = request(text, csv);
  assert.equal(data.check({columns, rows})?.problem, 'aggregate_sum');
  rows[0][1] = '-1';
  assert.deepEqual(data.check({columns, rows})?.columns, [2, 3]);
});
