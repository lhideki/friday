import assert from 'node:assert/strict';
import test from 'node:test';
import {documentProse} from '../../src/shared/document-prose.ts';

const columns = ['評価軸', '方式A', '方式B'];
const body =
  '比較します。\n| 評価軸 | 方式A | 方式B |\n|---|---|---|\n' +
  '| 信頼性 | 確認しやすいが、\n再検査は必要です。 | 相互確認が可能ですが、\n統合が必要です。 |\n' +
  '| 費用 | 少ない | 多い |\n\n結論を確認します。';

test('本文の途中にある表と折り返されたセルを復元し、前後の本文を保持します', () => {
  assert.deepEqual(documentProse(body), [
    {kind: 'text', value: '比較します。'},
    {
      kind: 'table',
      columns,
      rows: [
        ['信頼性', '確認しやすいが、 再検査は必要です。', '相互確認が可能ですが、 統合が必要です。'],
        ['費用', '少ない', '多い']
      ]
    },
    {kind: 'text', value: '\n結論を確認します。'}
  ]);
});

test('不完全な表、コード例、単なるパイプ記号は変更しません', () => {
  for (const text of [
    '| A | B |\n|---|---|\n| A |\n\n残りの本文',
    '```md\n| A | B |\n|---|---|\n| 1 | 2 |\n```',
    'A | B\n記号を説明します。',
    '    | A | B |\n    |---|---|\n    | 1 | 2 |'
  ]) {
    assert.deepEqual(documentProse(text), [{kind: 'text', value: text}]);
  }
});

test('表セルのHTML・画像・リンクは文字列として残します', () => {
  const raw = '| A | B |\r\n| :--- | ---: |\r\n| <img src=x onerror=alert(1)> | ![x](https://invalid.example) |';
  assert.deepEqual(documentProse(raw), [
    {
      kind: 'table',
      columns: ['A', 'B'],
      rows: [['<img src=x onerror=alert(1)>', '![x](https://invalid.example)']]
    }
  ]);
  assert.deepEqual(documentProse('A | B\n--- | ---\na\\|b | c'), [
    {kind: 'table', columns: ['A', 'B'], rows: [['a|b', 'c']]}
  ]);
});
