import assert from 'node:assert/strict';
import test from 'node:test';
import {documentProse} from '../../src/shared/document-prose.ts';
import {layoutSections, readingRating, finalRatings} from '../../src/tools/verification/experience.ts';
import {taxonomy} from '../../src/fleet/taxonomy.ts';

const table = [
  '| 評価軸 | 方式A | 方式B |',
  '|---|---|---|',
  '| 信頼性 | 設計と仕様の対応関係を逐一照合して全体を詳細に確認する必要があるため、実行前に確認条件を明示します。 | 比較条件を記録し、独立検査を行う事で不備を発見する機会を増やします。 |'
].join('\n');
const prose =
  '全体の確認を進める際には事前に評価条件を取り決め、各方式で測定した条件を記録し、独立した確認者が結果を照合できるようにしてください。';

test('段落・行の改行を追加しても表、コード、メタデータを原本のまま維持します', () => {
  const code = [
    '```text',
    'これは例示する長い文字列です、途中に区切りを含んでいても実行例の原文は変更しません。',
    '```'
  ].join('\n');
  for (const reading of ['line', 'paragraph']) {
    const body = [prose, table, code, prose, table.replaceAll('\n', '\r\n')].join('\n\n');
    const [edited] = layoutSections([{heading: '比較', body, topic: 'method'}], {reading});
    assert.notEqual(edited.body, body);
    assert.ok(edited.body.includes(table));
    assert.ok(edited.body.includes(table.replaceAll('\n', '\r\n')));
    assert.ok(edited.body.includes(code));
    assert.equal(edited.topic, 'method');
    assert.deepEqual(
      documentProse(edited.body).filter(p => p.kind === 'table'),
      documentProse(body).filter(p => p.kind === 'table')
    );
    assert.equal(edited.body.replaceAll('\n', ''), body.replaceAll('\n', ''));
  }
});

test('表の長さを本文一行として評価せず、セルが短い表だけの回答に改行を発注しません', () => {
  const policy = taxonomy.roles.UserReviewer.fuzzy;
  const columns = Array.from({length: 8}, (_, i) => '比較条件' + (i + 1));
  const values = columns.map((_, i) => '試験結果' + (i + 1));
  const section = {
    heading: '比較',
    body: [
      '| ' + columns.join(' | ') + ' |',
      '|' + columns.map(() => '---').join('|') + '|',
      '| ' + values.join(' | ') + ' |'
    ].join('\n')
  };
  assert.equal(readingRating(policy, [section]).score, 100);
  assert.equal(finalRatings(policy, [section])[1].action, undefined);
});

test('直接の答えを変えるだけの改行は提案せず、後続の説明は調整できます', () => {
  const policy = taxonomy.roles.UserReviewer.fuzzy;
  const value = 'North station, West station, Central station, South station, Harbor station';
  const first = {heading: 'Locations', body: value};
  const next = {heading: 'Notes', body: prose.repeat(2).replaceAll('。', '、')};
  assert.equal(finalRatings(policy, [first])[1].action, 'reading');
  assert.equal(finalRatings(policy, [first], value)[1].action, undefined);
  assert.equal(finalRatings(policy, [first, next], value)[1].action, 'reading');
  const result = layoutSections([first, next], {reading: 'paragraph'}, value);
  assert.deepEqual(result[0], first);
  assert.notEqual(result[1].body, next.body);
});
