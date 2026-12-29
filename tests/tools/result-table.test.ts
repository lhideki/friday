import assert from 'node:assert/strict';
import test from 'node:test';
import {checkTable, tableRequirements} from '../../src/tools/computation/result-table.ts';

const request = '添付の表を集計してください。';
const columns = '列名は順に「分類」、「回数」です。';

test('列指定は入力データや例から復元せず、明示した順番のみを使います', () => {
  for (const prefix of [
    '例えば、',
    '「例、',
    '出力例：',
    '\n入力データ：',
    '行,列\n',
    '\n',
    '別の資料です。',
    '検索結果も含めます。'
  ]) {
    assert.equal(tableRequirements(request + prefix + columns), undefined, prefix);
  }
  assert.equal(tableRequirements(request + columns + columns), undefined);
  assert.equal(tableRequirements(request + '列は順に「分類」「分類」です。'), undefined);
  assert.equal(tableRequirements(request + '列は順に「A」など「B」です。'), undefined);
  const result = tableRequirements(request + columns + '入力データ：表示しない。');
  assert.deepEqual(result, {columns: ['分類', '回数'], extra: columns});
  assert.deepEqual(tableRequirements('添付の表を集計し、' + columns)?.columns, ['分類', '回数']);
});

test('同じ指標名に複数の単位がある場合や作図が不要な場合は列を推測しません', () => {
  for (const text of [
    '分類別の距離を比べる棒グラフを作成してください。列は順に「分類」「距離(m)」「距離(km)」です。',
    '分類別の回数の棒グラフは不要です。' + columns,
    '棒グラフを作成してください。' + columns
  ]) {
    const result = tableRequirements('添付の表を集計し、' + text);
    assert.ok(result);
    assert.equal(result.chart, undefined);
  }
});

test('作図できない値や重複ラベルがあるときは全体を退け、空欄の補完や一部だけの描画を行いません', () => {
  const required = tableRequirements('添付の表を集計し、分類別の回数の棒グラフを作成してください。' + columns);
  assert.ok(required?.chart);
  const validate = (rows: string[][]) => checkTable(required, {columns: required.columns, rows});
  for (const bad of ['', ' ', '-1', '0.1234567', '0x10', 'NaN', '9007199254740991.1', '3e3', '1,000']) {
    assert.deepEqual(
      validate([
        ['A', '1'],
        ['B', bad]
      ]),
      {problem: 'chart_data'},
      bad
    );
  }
  for (const rows of [
    [['A', '1']],
    [
      ['A', '1'],
      ['A', '3']
    ],
    [
      ['A', '0'],
      ['B', '0']
    ],
    [
      ['A', '1'],
      ['', '3']
    ],
    Array.from({length: 9}, (_, i) => [String(i), '1'])
  ]) {
    assert.deepEqual(validate(rows), {problem: 'chart_data'});
  }
  assert.deepEqual(
    validate([
      ['A', '0'],
      ['B', '01.050']
    ]).comparison?.items,
    [
      {name: 'A', value: 0},
      {name: 'B', value: 1.05}
    ]
  );
});
