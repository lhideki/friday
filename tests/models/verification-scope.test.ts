import assert from 'node:assert/strict';
import test from 'node:test';
import {Runtime} from '../../src/runtime/runtime.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider, searchResponse} from '../fixtures/research-fixture.ts';

const quote = '代理での手続きには本人の同意が必要です。';
const source = 'https://example.com/source';
const summary = '内部だけの仮の要約です。';
const search = () => {
  const result = searchResponse();
  const content = result.output[1].content![0];
  content.text = quote + '[1]';
  Object.assign(content.annotations[0], {start_index: quote.length, end_index: content.text.length});
  return result;
};

function answers(body: string) {
  const sections = [{heading: '確認項目', body}];
  return {
    T1: {title: '手続き', summary, points: ['出典を確認します。'], criteria: ['必要な書類を示します。']},
    T2: {sections},
    T3: {points: ['本人の許可の要否を確認します。']},
    T4: {title: '手続き', summary, sections}
  };
}

test('検査票を受け取る両担当に、文章の検査範囲と出典の照合件数だけを伝えます', async t => {
  for (const strategy of ['single', 'hierarchical']) {
    const {provider, chats, searches} = await fakeProvider(search, answers(quote + ' [資料](' + source + ')'));
    const runtime = new Runtime({dir: ':memory:', provider});
    t.after(() => runtime.close());
    const state = await runtime.wait(
      runtime.start({
        strategy,
        budget: 1_500_000,
        iterations: 1,
        languageRoles: true,
        mission: 'Web検索で調べて比較報告書を作成し、出典のURLを明記してください。'
      })
    );
    assert.equal(state.status, 'completed');
    assert.equal(state.reserved, 0);
    assert.equal(searches.length, 1);
    assert.equal(state.reports.find(c => c.citationReview)?.citationReview?.compared, 1);
    for (const role of ['VERIFIER', 'OBSERVER']) {
      const call = expectValue(chats.find(c => c.task === role));
      assert.match(call.prompt, /"verificationScope"/);
      assert.match(call.prompt, /原資料が各主張を裏付けるか/);
      assert.match(call.prompt, /要件の網羅性や事実関係/);
      assert.match(call.prompt, /"polarity":\{"links":1,"compared":1,"reversed":0\}/);
      for (const value of [summary, source, quote]) assert.ok(!call.prompt.includes(value));
      assert.equal(chats.filter(c => c.task === role).length, 1);
    }
    assert.ok(
      chats
        .filter(c => !['VERIFIER', 'OBSERVER'].includes(c.task))
        .every(c => !c.prompt.includes('"verificationScope"'))
    );
  }
});

test('未照合のリンクを照合済みにせず、検索のない質問に調査実績を作りません', async t => {
  for (const web of [false, true]) {
    const {provider, chats, searches} = await fakeProvider(search, answers('提出先を確認します。'));
    const runtime = new Runtime({dir: ':memory:', provider});
    t.after(() => runtime.close());
    const state = await runtime.wait(
      runtime.start({
        mission: '窓口の手続きの流れを説明してください。',
        strategy: 'single',
        languageRoles: true,
        iterations: 1,
        budget: 1_500_000,
        ...(web ? {searchTopic: '公開窓口 利用案内'} : {})
      })
    );
    assert.equal(state.status, 'completed');
    assert.equal(searches.length, Number(web));
    for (const role of ['VERIFIER', 'OBSERVER']) {
      const {prompt} = expectValue(chats.find(c => c.task === role));
      assert.match(prompt, /"verificationScope"/);
      assert.match(prompt, /文書の検査は構成と形式/);
      assert.equal(prompt.includes('出典の形式や URL'), web);
      assert.doesNotMatch(prompt, /"polarity"/);
    }
  }
});
