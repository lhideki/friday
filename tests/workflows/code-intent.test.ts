import assert from 'node:assert/strict';
import test from 'node:test';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {openAIModels} from '../../src/models/catalog.ts';
import {plan} from '../../src/planning/planner.ts';

const catalog = {live: true, source: 'fixture', models: openAIModels};
function delivery(mission: string, strategy = 'single') {
  const p = plan({mission, strategy, budget: 1_500_000}, taxonomy.agents, catalog);
  assert.deepEqual(p.issues, [], mission);
  assert.equal(p.searches, 0, mission);
  assert.equal(p.resolved, strategy);
  return p.delivery;
}
test('コードやスクリプトへの質問をコード作成依頼にしません', () => {
  for (const strategy of ['single', 'hierarchical'])
    for (const q of [
      'What does this script do?',
      'Can you show me how the script works?',
      'Which settings do I need to use this snippet?',
      'Where is the script located',
      'Which script is the source of the error?',
      'Explain how a snippet differs from a full program.',
      'Who published the code example?',
      'Where is the script stored?',
      'What is the difference between a script and a compiled program?',
      'スクリプトとは何ですか？',
      'このコード例の仕組みを説明してください。'
    ]) {
      const d = delivery(q, strategy);
      assert.equal(d.purpose, 'explain', q);
      assert.equal(d.file, undefined, q);
    }
});

test('生成を求める疑問文や短いコードの依頼はテキスト出力のままです', () => {
  for (const q of [
    'Could you show me a snippet for sorting names?',
    'Please provide a code example of iteration.',
    'Can I get a shell script to count folders?',
    'A script for converting miles to kilometers.',
    'What is a code example of recursion?',
    'Write a Python function that parses dates.',
    'コード例を教えてください。',
    'サンプルコードを教えてください。',
    'サンプルコードを示してもらえますか？'
  ]) {
    const d = delivery(q);
    assert.equal(d.purpose, 'code', q);
    assert.equal(d.file, 'result.txt', q);
  }
});
test('単体で使うスクリプトの作成依頼は従来のファイル制作に送ります', () => {
  for (const q of ['Can you write a short Python script to count lines?', 'Pythonのスクリプトを書いてくれますか？']) {
    assert.equal(delivery(q).kind, 'artifact', q);
  }
});
test('実行や査読の依頼と資料の引用を区別します', () => {
  assert.equal(delivery('Run this Python script: print(4)').purpose, 'procedure');
  assert.equal(delivery('Review the Python script.').purpose, 'review');
  assert.equal(delivery('Translate this sentence into French: “Please write a script.”').purpose, 'translate');
  assert.notEqual(delivery('Write a script for a movie').purpose, 'code');
  assert.equal(delivery('What does “write a Python script” mean?').purpose, 'explain');
});

test('説明にコード例を添える依頼と、すでにある例への質問を区別します', () => {
  for (const mission of [
    'Can you explain recursion with a code example?',
    'Please explain recursion with a snippet.',
    'Illustrate the algorithm using a short Python snippet.',
    'Explain sorting and include a code example.',
    'サンプルコード付きで説明してください。',
    'コード例を交えて処理の流れを説明してください。',
    'スクリプトの例を添えて説明してください。'
  ]) {
    const d = delivery(mission);
    assert.equal(d.purpose, 'code', mission);
    assert.equal(d.file, 'result.txt', mission);
  }
  for (const mission of [
    'Can you explain the problem with this snippet?',
    'What is wrong with the script?',
    'What can I do with a snippet?',
    'Please explain iteration without a code example.',
    'Explain the purpose of the code example.',
    'サンプルコードなしで説明してください。'
  ])
    assert.equal(delivery(mission).purpose, 'explain', mission);
});

test('疑問形の修正依頼は更新したコードを返せる経路に残します', () => {
  for (const mission of [
    'Can you fix this snippet?',
    'Could you correct the syntax errors in this script?',
    'Could you refactor the snippet and explain what changed?',
    'Can you add a check for empty strings to the snippet?',
    'このスクリプトを修正してもらえますか？',
    'このソースコードを修正して理由を説明してください。'
  ]) {
    const d = delivery(mission + '\nSource: print(1');
    assert.equal(d.purpose, 'code', mission);
    assert.equal(d.file, 'result.txt', mission);
  }
  for (const mission of [
    'Can you explain what this script fixes?',
    'Is this snippet valid?',
    'Does the script support line breaks?',
    'Can you describe the behavior of this snippet?',
    'このスクリプトの修正箇所はどこですか？'
  ])
    assert.equal(delivery(mission + '\nSource: print(1').purpose, 'explain', mission);
});
