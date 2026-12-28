import test from 'node:test';
import assert from 'node:assert/strict';
import type {Answer} from '../../src/contracts/index.ts';
import {answerMarkdown} from '../../src/workflows/writing.ts';
import {textChecks} from '../../src/tools/verification/text.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {createDashboard} from '../../src/server/server.ts';
import {listen} from '../fixtures/http.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const body = [
  '比較の条件です。',
  '| 評価軸 | 方式A | 方式B |',
  '|---|---|---|',
  '| 信頼性 | 確認を行い、',
  '結果を照合します。 | 独立検査を行います。 |',
  '| 形式 | A\\|B | <img src=x onerror=alert(1)> |',
  '結論です。'
].join('\n');
const answer: Answer = {
  title: '比較資料',
  summary: '二つの方式を比較します。',
  sections: [{heading: '比較結果', body}]
};

test('新しい回答Markdownは本文中の表を安全に整形します', () => {
  const md = answerMarkdown({...answer, markdownVersion: 2});
  assert.match(md, /\| 評価軸 \| 方式A \| 方式B \|\n\| --- \| --- \| --- \|/);
  assert.match(md, /\| 信頼性 \| 確認を行い、 結果を照合します。 \| 独立検査を行います。 \|/);
  assert.match(md, /\| 形式 \| A\\\|B \| \\<img src=x onerror=alert\(1\)\\> \|/);
  assert.doesNotMatch(md, /(?<!\\)<img /);
  assert.match(md, /比較の条件です。/);
  assert.match(md, /結論です。/);
});

test('保存済み回答の従来形式と指定ファイルの逐語的本文を保持し、検査で両形式を区別します', () => {
  const old = answerMarkdown(answer);
  const formatted = answerMarkdown({...answer, markdownVersion: 2});
  assert.match(old, /\\\| 評価軸 \\\|/);
  assert.notEqual(old, formatted);
  assert.equal(
    answerMarkdown({...answer, file: 'result.txt', markdownVersion: 2}),
    answerMarkdown({...answer, file: 'result.txt'})
  );
  const files = {
    'answer.json': JSON.stringify(answer),
    'answer.md': old,
    'spec.json': JSON.stringify({points: []}),
    'draft.json': JSON.stringify({sections: answer.sections}),
    'findings.json': JSON.stringify({points: ['確認します。']})
  };
  const r = new Runtime({dir: ':memory:'});
  try {
    const mission = '資料を比較してください。';
    const delivery = r.preview({mission}).delivery;
    const check = (data: typeof files) =>
      textChecks(data, mission, [], delivery).find(c => c.name === '回答と Markdown が一致します')?.ok;
    assert.equal(check(files), true);
    const current = {...files, 'answer.json': JSON.stringify({...answer, markdownVersion: 2})};
    assert.equal(check(current), false);
    assert.equal(check({...current, 'answer.md': formatted}), true);
  } finally {
    r.close();
  }
});

test('最終成果物として新形式の回答Markdownを保存し、原本のJSONと検査結果を維持します', async t => {
  const {provider} = await fakeProvider(undefined, {
    T1: {title: answer.title, summary: answer.summary, points: ['比較条件を確認します。']},
    T2: {sections: answer.sections},
    T3: {points: ['根拠を確認します。']},
    T4: answer
  });
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const state = await r.wait(
    r.start({
      mission: '方式Aと方式Bの特徴を比較する報告書を作成してください。',
      live: true,
      budget: 1000000,
      iterations: 1
    })
  );
  assert.equal(state.status, 'completed');
  const files = r.textFiles(state.id, state.rev, state.iteration);
  const result = JSON.parse(files['answer.json']) as Answer;
  assert.equal(result.markdownVersion, 2);
  assert.deepEqual(result.sections, answer.sections);
  assert.match(files['answer.md'], /\| 評価軸 \| 方式A \| 方式B \|/);
  assert.match(files['answer.md'], /確認を行い、 結果を照合します。/);
  assert.equal(files['answer.md'], answerMarkdown(result));
  const base = await listen(createDashboard(r), t);
  const downloaded = await fetch(base + '/apps/' + state.id + '/' + state.rev + '/' + state.iteration + '/answer.md');
  assert.equal(downloaded.status, 200);
  assert.match(downloaded.headers.get('content-type') ?? '', /^text\/markdown/);
  assert.equal(await downloaded.text(), files['answer.md']);
});
