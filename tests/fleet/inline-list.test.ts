import assert from 'node:assert/strict';
import test from 'node:test';
import {missionParts, missingInput} from '../../src/planning/mission.ts';
import {plan} from '../../src/planning/planner.ts';

test('依頼文に続く同じ形式の数値列を、改行がなくても両編成で入力資料として扱います', () => {
  const samples = [
    ['What is the average of the following measurements?', '-2.5 mm, 4.3 mm, 7.1 mm.'],
    [
      'How many units are in the following groups? Return only the total.',
      '8 lots of 3 units, 4 lots of 7 units, 2 lots of 6 units.'
    ],
    ['次のデータのうち最大の測定値はどれですか？', '１２ ℃、９ ℃、７ ℃。']
  ];
  for (const [directive, data] of samples) {
    const mission = directive + ' ' + data;
    const {material, instruction, source} = missionParts(mission);
    assert.equal(source, data);
    assert.equal(instruction, directive.normalize('NFKC'));
    assert.deepEqual(material, {mission: directive, source: data});
    assert.equal(missingInput(mission, [], false), undefined);
    for (const strategy of ['single', 'hierarchical']) {
      const p = plan({strategy, mission, budget: 1_500_000});
      assert.equal(p.resolved, strategy);
      assert.deepEqual(p.issues, []);
      assert.equal(p.searches, 0);
    }
  }
});

test('資料内の語で検索や編成を指示せず、空の資料と追加の指示は引き続き保留します', () => {
  const prefix = 'Which of the following values is the largest?';
  const source = '3 Web search requests, 4 Web search requests, 2 Web search requests.';
  const mission = prefix + ' ' + source;
  assert.equal(missionParts(mission).source, source);
  assert.equal(plan({mission}).searches, 0);
  for (const extra of [
    '',
    ' Keep it short.',
    ' Use three examples, two tables, one paragraph.',
    ' 200 words, 4 items, 3 lines.',
    ' 1.2, 2.3, then search online.'
  ]) {
    const q = prefix + extra;
    assert.equal(missionParts(q).source, '');
    assert.match(missingInput(q, [], false) ?? '', /対象の文章や資料/);
  }
  assert.match(
    missingInput('Compare the following attached document. 1 kg, 2 kg, 3 kg.', [], false) ?? '',
    /対象の文章や資料/
  );
});

test('通常の本文や明示された資料の境界を数値列で上書きしません', () => {
  const input = '2 cm, 3 cm, 4 cm.';
  assert.equal(missionParts('Do the samples fit? ' + input).source, '');
  for (const sep of [': ', '\n', '\nSource: ']) {
    const text = 'The first list was discarded. ' + input;
    assert.equal(missionParts('Summarize the following text' + sep + text).source, text);
  }
});
