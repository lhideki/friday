import assert from 'node:assert/strict';
import test from 'node:test';
import type {Research} from '../../src/contracts/index.ts';
import {citationReview} from '../../src/tools/verification/citation-review.ts';

const url = 'https://example.com/reference';
const title = 'Reference material';
function summary(text: string, source = url): Research {
  return {text, perspective: '確認', citations: [{title, url: source, start: 0, end: text.length}]};
}
function compare(reports: Research[], statement: string) {
  const text = statement + ' ' + url;
  return citationReview(reports, text, [{url, start: text.indexOf(url)}]);
}

test('同じ出典が説明した同じ条件に限定し、要約と肯定・否定が逆の記述を検出します', () => {
  for (const [claim, inverse] of [
    ['事前の許可が必要です。', '事前の許可が不要です。'],
    ['窓口で申請できます。', '窓口で申請できません。'],
    ['Applicants must retain the receipt.', 'Applicants must not retain the receipt.']
  ]) {
    for (const [source, answer] of [
      [claim, inverse],
      [inverse, claim]
    ]) {
      assert.equal(compare([summary(source)], source).reversed, 0);
      const result = compare([summary(source)], answer);
      assert.equal(result.compared, 1);
      assert.equal(result.reversed, 1);
      assert.equal(compare([summary(source, 'https://example.com/other')], answer).compared, 0);
      assert.equal(compare([summary(source), summary(answer)], answer).compared, 0);
      assert.equal(compare([summary('条件付きで' + source)], answer).compared, 0);
      assert.doesNotMatch(JSON.stringify(result), /許可|請求|receipt|example\.com/);
    }
  }
});

test('翻訳・言い換え・条件の部分引用・複数主張の曖昧な対応は照合済みにしません', () => {
  const claim = '本人からの同意が必要です。';
  const partial = summary('例外時に限り' + claim);
  partial.citations[0].start = '例外時に限り'.length;
  const answer = claim.replace('必要', '不要');
  for (const item of [
    partial,
    summary('Applicants must give consent.'),
    summary('本人からの同意が必要となります。'),
    summary('適用除外です。' + claim)
  ])
    assert.equal(compare([item], answer).compared, 0);
  const full = summary(claim);
  assert.equal(compare([full], '「' + answer + '」は誤りです。').compared, 0);
  assert.equal(compare([full], answer + ' [1]\n' + claim + ' [1]\n[1]:').compared, 0);
});
