import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test, {type TestContext} from 'node:test';
import type {MissionInput} from '../../src/contracts/index.ts';
import {prepareAttachments} from '../../src/planning/attachments.ts';
import {estimateWithLanguage} from '../../src/agents/strategy-advice.ts';
import {validateRegistry} from '../../src/fleet/registry.ts';
import {generationModels, taxonomy} from '../../src/fleet/taxonomy.ts';
import {openAIModels} from '../../src/models/catalog.ts';
import {sample} from '../../src/planning/scope.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {createRun} from '../../src/runtime/state.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const allowed = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.3-astra'];
const [luna, terra, sol, astra] = allowed;
const legacy = 'gpt-5.4-mini';
const mission = 'Web 検索して一般的なタスク管理アプリを作成してください。追加の査読は不要です。';
const input = {mission, strategy: 'team', budget: 5000000, iterations: 2, languageRoles: true, allowJoins: false};

async function setup(t: TestContext, ids: string[], failFirst = false) {
  const mock = await fakeProvider();
  mock.provider.catalog.models = structuredClone(openAIModels.filter(m => ids.includes(m.id)));
  let checks = 0;
  const runtime = new Runtime({
    dir: ':memory:',
    provider: mock.provider,
    runner: async () => [{name: '保存', target: 'T3', ok: !failFirst || ++checks > 1}],
    inspectUser: async () => []
  });
  t.after(() => runtime.close());
  return {...mock, runtime};
}

test('新規生成の範囲を設定で一元管理し、未知・重複・範囲外の優先モデルを拒否します', () => {
  assert.deepEqual(taxonomy.system2Models, allowed);
  for (const ids of [[], [...allowed, 'unknown'], [...allowed, sol], [terra, luna, sol]]) {
    assert.throws(() => validateRegistry({...taxonomy, system2Models: ids}), /model-policy.yaml/);
  }
  const changed = structuredClone(taxonomy);
  changed.routing['cap.fit'].targetModels = [legacy];
  assert.throws(() => validateRegistry(changed), /targetModels/);
  assert.equal(generationModels(taxonomy.catalog), taxonomy.catalog.models);
  assert.ok(openAIModels.some(m => m.id === legacy && m.input === 0.75 && m.output === 4.5));
});

test('利用可能な候補だけを全構成に使い、市場型でも計画と統合を優先し、判定は別に選びます', async t => {
  const {runtime, provider} = await setup(
    t,
    openAIModels.map(m => m.id)
  );
  assert.deepEqual(
    generationModels(provider.catalog)
      .map(m => m.id)
      .sort(),
    [...allowed].sort()
  );
  for (const strategy of Object.keys(taxonomy.structures)) {
    const p = runtime.preview({...input, mission: sample, strategy});
    assert.deepEqual(p.issues, [], strategy);
    for (const task of p.tasks.filter(t => t.quality)) {
      assert.ok(task.ranking?.length && task.ranking.every(row => allowed.includes(row.id)), strategy);
      if (['T1', 'T4'].includes(task.id)) assert.deepEqual([task.model, task.effort], [astra, 'high'], strategy);
      else assert.deepEqual([task.model, task.effort], [terra, 'none'], strategy);
    }
  }
  // An independent, synthetic Decisions endpoint need not be a generator.
  const decider = provider.catalog.models.find(m => m.id === luna)!;
  provider.catalog.models = [
    {...decider, id: 'decisions-fixture', decisionOnly: true},
    ...provider.catalog.models.filter(m => m.id !== luna)
  ];
  for (const mode of ['fleet', 'uniform', 'single']) {
    const p = runtime.preview({...input, mode, model: sol});
    assert.deepEqual(p.issues, []);
    assert.ok(
      p.tasks.filter(t => t.quality).every(t => t.model === sol && t.models?.decision?.model === 'decisions-fixture')
    );
    assert.ok(p.officers?.some(o => o.role === 'Router' && o.calls[0].model === 'decisions-fixture'));
    assert.throws(() => runtime.preview({...input, mode, model: legacy}), /System 2/);
  }
});

test('候補なし・検索条件不足の場合は検索必須の命題を推定でも実行でも保留します', async t => {
  for (const ids of [[legacy], [luna, terra], [luna, terra, legacy]]) {
    const {runtime, provider, decisions, searches, chats} = await setup(t, ids);
    const models = generationModels(provider.catalog);
    assert.ok(models.every(m => !m.skills?.includes('reasoning') && !m.webSearch));
    const q = await estimateWithLanguage(runtime, input);
    assert.match(q.issues.join(' '), /Web 検索対応モデル/);
    if (!models.length) assert.match(q.issues.join(' '), /System 2/);
    const s = await runtime.wait(runtime.start(input));
    assert.equal(s.status, 'blocked');
    assert.equal(s.cost + s.reserved, 0);
    assert.equal(chats.length + searches.length + decisions.length, 0);
  }
});

test('利用可能な検索担当が Sol だけなら推定から再試行・最終報告まで送信範囲と推論量を守ります', async t => {
  const {runtime, chats, decisions, searches} = await setup(t, [legacy, luna, sol], true);
  const opts = {...input, draftId: randomUUID()};
  const q = await estimateWithLanguage(runtime, opts);
  assert.ok(q.estimateId);
  const s = await runtime.wait(runtime.start({...opts, estimateId: q.estimateId}));
  assert.equal(s.status, 'completed');
  assert.equal(s.iteration, 2);
  assert.deepEqual(
    searches.map(c => [c.model, c.reasoning.effort]),
    [[sol, 'low']]
  );
  assert.ok(decisions.length && decisions.every(c => c.model === luna && !('reasoning_effort' in c)));
  assert.ok(chats.every(c => c.model === sol && ['low', 'medium', 'high'].includes(c.effort!)));
  for (const task of ['ESTIMATE', 'T1', 'T4', 'VERIFIER', 'OBSERVER', 'REPORTER'])
    assert.equal(chats.find(c => c.task === task)?.effort, 'high', task);
  assert.deepEqual(
    chats.filter(c => c.task === 'T3').map(c => c.effort),
    ['low', 'medium']
  );
  assert.ok(s.cost <= input.budget && !s.reserved);
  assert.ok(runtime.read(s.id).events.every(e => e.total + e.reserved <= input.budget));
});

// Prepare a snapshot using the former eligibility rule, then restore the
// current policy before recording, resuming or issuing any request.
function savedRun(runtime: Runtime, options: MissionInput = {}) {
  const current = taxonomy.system2Models;
  try {
    taxonomy.system2Models = [...current, legacy];
    const p = runtime.preview({...input, mission: sample, model: legacy, decisions: false, ...options});
    assert.deepEqual(p.issues, []);
    const s = createRun(p, randomUUID(), Date.now());
    s.status = 'paused';
    return s;
  } finally {
    taxonomy.system2Models = current;
  }
}

test('停止済みの旧指定だけは承認済みのまま再開・精算し、設定不一致や再選択で代替しません', async t => {
  const {runtime, provider, chats} = await setup(t, [legacy, sol]);
  const s = savedRun(runtime);
  runtime.record(s, 'plan', s.plan.reason, {definition: s.plan});
  assert.throws(() => runtime.start(s.plan.config), /System 2/);
  const models = provider.catalog.models;
  provider.catalog.models = models.filter(m => m.id !== legacy);
  assert.throws(() => runtime.control(s.id, 'resume'), /モデル設定/);
  assert.equal(runtime.state(s.id).status, 'paused');
  assert.equal(chats.length, 0);
  provider.catalog.models = models;
  assert.throws(() => runtime.control(s.id, 'steer', '表現を修正してください。'), /生成候補/);
  runtime.control(s.id, 'resume');
  const finished = await runtime.wait(s.id);
  assert.equal(finished.status, 'completed');
  assert.ok(chats.some(c => c.task === 'REPORTER'));
  assert.ok(chats.every(c => c.model === legacy));
  assert.equal(finished.cost, chats.length * Math.ceil(120 * 0.75 + 45 * 4.5));
  assert.equal(finished.reserved, 0);
  assert.ok(runtime.observations.history(provider.catalog).some(h => h.model === legacy));
  assert.ok(
    runtime
      .preview(input)
      .tasks.filter(t => t.quality)
      .every(t => t.model === sol)
  );
});

test('旧指定の未反映指示は取り消して再開でき、検査で不合格でも新しい生成に流用しません', async t => {
  const {runtime, chats} = await setup(t, [legacy, sol], true);
  const s = savedRun(runtime);
  s.pending.push({target: 'fleet', message: '優先条件を再検討してください。'});
  runtime.record(s, 'plan', s.plan.reason, {definition: s.plan});
  assert.throws(() => runtime.control(s.id, 'resume'), /指示を取り消す/);
  assert.equal(chats.length, 0);
  runtime.control(s.id, 'undo');
  runtime.control(s.id, 'resume');
  const result = await runtime.wait(s.id);
  assert.equal(result.status, 'failed');
  assert.match(runtime.read(s.id).events.at(-1)!.text, /自動で再試行できません/);
  assert.equal(chats.filter(c => c.task === 'T3').length, 1);
  assert.ok(chats.every(c => c.model === legacy));
  assert.equal(result.reserved, 0);
});

test('停止後に未実施の監査・報告に必要なモデルだけが利用できなくなっても再開前に検出します', async t => {
  const {runtime, provider, chats} = await setup(t, [legacy, sol]);
  const s = savedRun(runtime);
  // An automatic assignment can have separate models for execution and reporting.
  s.plan.config.model = '';
  s.plan.tasks = runtime.preview({...input, mission: sample, decisions: false}).tasks;
  assert.ok(s.plan.tasks.every(t => t.model !== legacy));
  runtime.record(s, 'plan', s.plan.reason, {definition: s.plan});
  provider.catalog.models = provider.catalog.models.filter(m => m.id !== legacy);
  assert.throws(() => runtime.control(s.id, 'resume'), /モデル設定/);
  assert.equal(runtime.state(s.id).status, 'paused');
  assert.equal(chats.length, 0);
});

test('承認済みの旧モデルによる初回の計算結果を維持し、別案や並列個体には再利用しません', async t => {
  const {provider, chats} = await fakeProvider(undefined, {
    T1: {technical: '評価の基準を守ります。', user: '誤りの影響を確認します。'},
    T2: {name: '処理案', command: "jq '[.query[]|0.01]' input.json", hypothesis: '検証します。'},
    T4: {note: '使用前に別の環境で検算してください。'}
  });
  provider.catalog.models = openAIModels.filter(m => [legacy, sol].includes(m.id));
  const runtime = new Runtime({dir: ':memory:', provider});
  t.after(() => runtime.close());
  const file = (name: string, text: string) => ({name, data: Buffer.from(text).toString('base64')});
  const attachments = [
    file(
      'a.csv',
      'id,area,y\n' + Array.from({length: 80}, (_, i) => [i, i % 2 ? 'alpha' : 'beta', i % 2].join(',')).join('\n')
    ),
    file('b.csv', 'id,area\n100,alpha\n101,beta')
  ];
  const s = savedRun(runtime, {
    mission: '添付の表で二値分類を行い、予測してください。評価指標はF1です。F1>0.9を達成してください。',
    attachments,
    iterations: 3,
    allowJoins: true,
    strategy: 'auto'
  });
  runtime.record(s, 'plan', s.plan.reason, {definition: s.plan}, {}, prepareAttachments(attachments));
  runtime.control(s.id, 'resume');
  const result = await runtime.wait(s.id);
  assert.equal(result.status, 'completed');
  assert.equal(chats.filter(c => c.task === 'T2').length, 1);
  assert.ok(chats.every(c => c.model === legacy));
  assert.equal(result.reserved, 0);
  assert.ok(runtime.read(s.id).events.some(e => e.type === 'experiment_stop' && e.text.includes('追加の提案を見送り')));
});
