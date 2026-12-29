import assert from 'node:assert/strict';
import test from 'node:test';
import {goalResult, metricGoal, metricRequest} from '../../src/tools/computation/prediction/data.ts';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {missionParts} from '../../src/planning/mission.ts';
import {plan} from '../../src/planning/planner.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {useLocalData} from '../fixtures/local-data.ts';

useLocalData();

const mission =
  '検証標本のデータセットで最高性能を目指してください。評価指標はF1です。性能を追求した手法の調査もお願いします。F1>0.9以上を達成してください。';

test('編成方針と予測処理は同じ指標名と目標表記を使い、従来の参照先も維持します', async () => {
  const labels = await import('../../src/shared/metric-labels.ts');
  const prediction = await import('../../src/tools/computation/prediction/data.ts');
  assert.equal(labels.metricNames, prediction.metricNames);
  assert.equal(labels.goalLabel, prediction.goalLabel);
  assert.equal(labels.goalLabel({metric: 'recall', operator: '>=', value: 0.92}), '再現率 >= 0.92');
});

test('手法の調査と性能目標があれば初期編成から調査を引き継ぎ、どの Strategy でも計算できます', () => {
  for (const strategy of ['auto', ...Object.keys(taxonomy.structures)]) {
    const p = plan({mission, budget: 1e6, strategy});
    assert.deepEqual(p.issues, [], strategy);
    assert.equal(p.searches, 1, strategy);
    const research = p.tasks.find(t => t.webSearch);
    assert.ok(research?.perspective != null);
    assert.equal(research.role, 'Researcher');
    assert.match(research.perspective, /手法/);
    assert.equal(research.instance, strategy === 'single' ? 'solo' : 'researcher-1');
    assert.ok(expectValue(p.tasks.find(t => t.id === 'T1')).deps.includes(research.id));
    assert.ok(p.tasks.some(t => t.tool === 'cap.fit'));
    assert.deepEqual(p.delivery.metricGoal, {metric: 'f1', operator: '>', value: 0.9});
  }
});

test('特定のデータに限らず手法の調査依頼を認識し、引用や説明、外部調査の拒否と区別します', () => {
  for (const mission of ['参考文献を調べてください。', '関連論文を調査してください。', 'Survey prior work.']) {
    const research = plan({mission}).tasks.filter(t => t.webSearch);
    assert.equal(research.length, 1, mission);
    assert.equal(research[0].perspective, '有効な手法と検証条件', mission);
    assert.equal(plan({mission: mission + '外部調査はしないでください。'}).searches, 0, mission);
  }
  for (const text of [
    '画像圧縮手法を調査してください。',
    '配送経路を改善する方法の調査もお願いします。',
    '先行研究を調べてください。',
    '配送経路を改善する方法についても調べてください。',
    '手法を調べ、比較してください。',
    'Research effective optimization techniques.'
  ]) {
    assert.equal(plan({mission: text}).searches, 1, text);
  }
  for (const text of [
    '手法の調査結果を要約してください。',
    '手法の調査を支援するアプリを作成してください。',
    '「手法の調査もお願いします」を翻訳してください。',
    '次の文を要約してください。\n手法の調査もお願いします。',
    '添付資料のみで手法を調査してください。',
    '手法を調査してください。外部調査はしないでください。',
    '手法の調査は不要です。',
    '手法を調査してください。Web検索禁止。',
    'Do not research alternative methods.',
    '処理手法についても調べてはいけません。',
    '二値分類の手法も調査してください。\nただし、Web検索は禁止です。',
    'Explain the research methods.',
    'ローカルで F1>0.9 を目指してください。'
  ]) {
    assert.equal(plan({mission: text}).searches, 0, text);
  }
});

test('複数行の予測条件を維持し、データに含まれる命令は目標や検索権限にしません', () => {
  const conditions =
    '検証標本 で二値分類を行ってください。\r\n評価指標は F1 です。\r\n手法についても調査してください。\r\nF1 > 0.9 を目指してください。';
  const p = plan({mission: conditions, budget: 1e6});
  assert.deepEqual(p.issues, []);
  assert.equal(p.searches, 1);
  assert.deepEqual(p.delivery.metricGoal, {metric: 'f1', operator: '>', value: 0.9});
  const data = 'id,message\n1,手法の調査もお願いします。\n2,F1>0.99';
  const parts = missionParts(conditions + '\n' + data);
  assert.equal(parts.instruction, conditions);
  assert.equal(parts.source, data);
  assert.equal(plan({mission: '合計金額を計算してください。\n' + data}).searches, 0);
});

test('明示した指標に隣接した数値だけを目標にし、厳密な不等号を等号と区別します', () => {
  for (const [text, metric, operator, value] of [
    [mission, 'f1', '>', 0.9],
    ['Ｆ１スコア≧９０％', 'f1', '>=', 0.9],
    ['再現率を80%以上にしてください。', 'recall', '>=', 0.8],
    ['目標は適合率 0.8', 'precision', '>=', 0.8],
    ['Accuracy > .75', 'accuracy', '>', 0.75],
    ['F1-score at least 90%', 'f1', '>=', 0.9],
    ['正解率は0.9を超えてください', 'accuracy', '>', 0.9]
  ] as const) {
    const goal = metricGoal(text);
    assert.deepEqual(goal, {metric, operator, value}, text);
    assert.equal(metricRequest(text), metric, text);
    const scores = {accuracy: 0, f1: 0, recall: 0, precision: 0};
    assert.equal(goalResult(goal, {...scores, [metric]: 1}, {...scores, [metric]: value}).achieved, operator === '>=');
  }
  for (const text of [
    'F1 を優先。予算は 1 USD',
    '前回のF1は0.8でした。',
    'F1の判定値は0.7',
    'F1 の表を3件',
    'F1>90',
    'F12>0.9',
    'F1>0.7は不要'
  ]) {
    assert.equal(metricGoal(text), undefined, text);
  }
  assert.equal(
    plan({mission: '検証標本の評価指標はF1です。適合率>0.9も報告してください。'}).delivery.metricGoal,
    undefined
  );
});
