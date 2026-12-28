import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import {openAIModels} from '../../src/models/catalog.ts';
import {plan} from '../../src/planning/planner.ts';
import {savedOptions} from '../../src/planning/scope.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const mission = '毎日の習慣のアイデアを3つ提案してください。';
const sections = ['記録します。', '事前に準備します。', '定期的に見直します。'].map((body, i) => ({
  heading: '案' + (i + 1),
  body
}));
const options = {mission, budget: 3000000, iterations: 2, languageRoles: true, allowJoins: false};

async function fixture(t: TestContext) {
  const {provider, chats} = await fakeProvider(undefined, {
    T1: {title: '提案', summary: '条件を確認しました。', points: ['3件を提示します。']},
    T2: {sections},
    T3: {points: ['件数を確認します。']},
    T4: {title: '回答', summary: '異なる案を提示します。', sections}
  });
  provider.catalog.models = [...openAIModels].reverse();
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const complete = provider.complete;
  let edits = 0;
  provider.complete = async req => {
    const result = await complete(req);
    if (req.task !== 'T4' || edits++) return result;
    return {...result, text: JSON.stringify({...JSON.parse(result.text!), sections: sections.slice(0, 2)})};
  };
  return {r, provider, chats};
}

test('単一構成でも兼務する計画と統合に優先順を適用し、制作と分析の推論量は維持します', async t => {
  const {r, provider, chats} = await fixture(t);
  const decide = provider.decide!;
  provider.decide = async request => {
    const response = await decide(request);
    for (const answer of response.answers ?? []) if (answer.name === 'routing') answer.choice = 'economy';
    return response;
  };
  const input = {...options, strategy: 'single'};
  const preview = r.preview(input);
  for (const task of preview.tasks.filter(t => t.quality)) {
    const lead = ['T1', 'T4'].includes(task.id);
    assert.equal(task.role, 'Generalist');
    assert.equal(task.instance, 'solo');
    assert.equal(task.model, lead ? 'gpt-6.3-astra' : task.id === 'T2' ? 'gpt-6.1-terra' : 'gpt-6.2-sol');
    assert.equal(task.effort, lead ? 'high' : 'low');
  }
  const s = await r.wait(r.start(input));
  assert.equal(s.status, 'completed');
  assert.equal(s.iteration, 2);
  assert.ok(r.read(s.id).events.some(e => e.assessment?.choice === 'economy'));
  assert.ok(chats.filter(c => c.task === 'T1' || c.task === 'T4').every(c => c.limit === 3200));
  assert.deepEqual(
    chats.filter(c => c.task === 'T1' || c.task === 'T4').map(c => [c.model, c.effort]),
    [
      ['gpt-6.3-astra', 'high'],
      ['gpt-6.3-astra', 'high'],
      ['gpt-6.2-sol', 'high']
    ]
  );
  assert.ok(s.cost <= input.budget && !s.reserved);
  assert.ok(!s.plan.tasks.some(t => t.join));
  const pinned = r.preview({...input, model: 'gpt-6.2-sol'});
  assert.ok(pinned.tasks.filter(t => t.quality).every(t => t.model === 'gpt-6.2-sol'));
});

test('実績で上位モデルが外れた作業だけ次の役割別候補を使い、指定されたモデルは維持します', async t => {
  const {r, provider} = await fixture(t);
  const task = r.preview(options).tasks.find(t => t.id === 'T4')!;
  assert.equal(task.model, 'gpt-6.3-astra');
  for (let i = 0; i < 3; i++)
    r.observations.add(
      {id: 'attempt-' + i, iteration: 1, plan: {catalog: provider.catalog}},
      {...task, api: 'chat'},
      1,
      30,
      0
    );
  const p = r.preview(options);
  const merge = p.tasks.find(t => t.id === 'T4')!;
  assert.equal(p.tasks.find(t => t.id === 'T1')?.model, 'gpt-6.3-astra');
  assert.equal(merge.model, 'gpt-6.2-sol');
  assert.ok(merge.excluded?.some(note => note.includes('gpt-6.3-astra') && note.includes('合格率')));
  const pinned = r.preview({...options, model: 'gpt-6.3-astra'});
  assert.equal(pinned.tasks.find(t => t.id === 'T4')?.model, 'gpt-6.3-astra');
});

test('最終統合の差し戻しでは未試行の役割別候補を優先し、原稿・分析をやり直しません', async t => {
  const {r, chats} = await fixture(t);
  const s = await r.wait(r.start(options));
  assert.equal(s.status, 'completed');
  assert.equal(s.iteration, 2);
  assert.deepEqual(
    chats.filter(c => c.task === 'T4').map(c => [c.model, c.effort]),
    [
      ['gpt-6.3-astra', 'high'],
      ['gpt-6.2-sol', 'high']
    ]
  );
  assert.deepEqual(
    chats.filter(c => ['T2', 'T3'].includes(c.task)).map(c => c.effort),
    ['low', 'low']
  );
  for (const role of ['VERIFIER', 'OBSERVER', 'REPORTER']) {
    const req = chats.find(c => c.task === role);
    assert.equal(req?.model, 'gpt-6.3-astra');
    assert.equal(req?.effort, 'high');
  }
  const {events} = r.read(s.id);
  assert.deepEqual(
    events.filter(e => e.type === 'model_change').map(e => e.model),
    ['gpt-6.2-sol']
  );
  assert.equal(
    s.cost,
    events.filter(e => e.type === 'usage').reduce((n, e) => n + (e.cost ?? 0), 0)
  );
  assert.ok(s.cost <= options.budget && !s.reserved);
});

test('統合の不合格後に上位候補が一つでも予算を満たせば同じ推論量で再検査します', async t => {
  for (const model of ['gpt-6.2-sol', 'gpt-6.3-astra']) {
    const {r, chats, provider} = await fixture(t);
    provider.catalog.models = provider.catalog.models.filter(m =>
      [model, 'gpt-6.1-terra', 'gpt-6-luna'].includes(m.id)
    );
    const s = await r.wait(r.start(options));
    assert.equal(s.status, 'completed');
    assert.deepEqual(
      chats.filter(c => c.task === 'T4').map(c => [c.model, c.effort]),
      [
        [model, 'high'],
        [model, 'high']
      ]
    );
    assert.equal(chats.find(c => c.task === 'T2')?.model, 'gpt-6.1-terra');
    assert.equal(s.reserved, 0);
    assert.ok(s.cost <= s.plan.config.budget);
  }
});

test('統合の再検査と報告まで入る候補を選び、明示指定と共通モデルを維持します', async t => {
  for (const config of [{budget: 300000}, {model: 'gpt-6.2-sol'}, {mode: 'uniform'}]) {
    const {r, chats} = await fixture(t);
    const s = await r.wait(r.start({...options, ...config}));
    assert.equal(s.status, 'completed');
    const edits = chats.filter(c => c.task === 'T4');
    assert.equal(edits.length, 2);
    assert.ok(edits.every(c => c.effort === 'high'));
    if (config.budget) {
      assert.deepEqual(
        edits.map(c => c.model),
        ['gpt-6.2-sol', 'gpt-6.2-sol']
      );
    } else {
      assert.equal(new Set(chats.map(c => c.model)).size, 1);
      if (config.model) assert.equal(edits[1].model, config.model);
    }
    assert.ok(chats.some(c => c.task === 'REPORTER'));
    assert.ok(s.cost <= s.plan.config.budget && !s.reserved);
  }
});

test('検査担当の上位候補だけが予算に収まらない場合は報告書と high を維持します', async t => {
  const {r} = await fixture(t);
  const full = r.preview(options);
  const verifier = full.officers!.find(o => o.role === 'Verifier')!;
  const economy = r.preview({...options, budget: 300000}).officers!.find(o => o.role === 'Verifier')!;
  const b = full.budgetEstimate!;
  // The highest tier can fit its generation here, but not its decision.
  // A lower-priced verifier still fits both operations and the full report.
  const edge = r.preview({...options, budget: b.recommended - 1});
  const fallback = edge.officers!.find(o => o.role === 'Verifier')!;
  assert.equal(fallback.calls.at(-1)?.model, 'gpt-6.2-sol');
  assert.equal(fallback.calls.at(-1)?.effort, 'high');
  assert.equal(fallback.calls[0].api, 'decisions');
  assert.equal(edge.officers?.find(o => o.role === 'Reporter')?.document, true);
  const budget = Math.ceil((b.initial + b.retry - verifier.ceiling + economy.ceiling) / 100) * 100;
  const limited = r.preview({...options, budget});
  const assessment = limited.officers!.find(o => o.role === 'Verifier')!.calls.at(-1)!;
  assert.equal(assessment.model, 'gpt-6.2-sol');
  assert.equal(assessment.effort, 'high');
  assert.equal(limited.budgetEstimate?.recommended, budget);
  assert.deepEqual(
    limited.officers?.filter(o => o.role !== 'Verifier'),
    full.officers?.filter(o => o.role !== 'Verifier')
  );
  assert.equal(limited.officers?.find(o => o.role === 'Reporter')?.document, true);
  const below = r.preview({...options, budget: budget - 1});
  assert.ok(!below.officers?.find(o => o.role === 'Reporter')?.document);
  const approved = plan({...savedOptions(full.config, full.resolved), budget}, undefined, full.catalog);
  assert.deepEqual(approved.officers, full.officers);
  assert.equal(r.preview({...options, languageRoles: JSON.parse('"false"')}).officers?.length ?? 0, 0);
});

test('独立査読と利用者評価は統合の水準から始め、明示指定と予算を守ります', async t => {
  for (const config of [{budget: 3000000}, {budget: 700000}, {model: 'gpt-6.2-sol'}, {mode: 'uniform'}]) {
    const {provider, chats} = await fakeProvider(undefined, {
      T1: {title: 'お知らせ', summary: '参加を募ります。', points: ['開催日'], support: 'Advisor'},
      T2: {sections, support: 'UserReviewer'},
      T3: {points: ['参加費を確認してください。'], support: 'Reviewer'},
      T4: {title: '集会の案内', summary: '参加者を募集します。', sections}
    });
    provider.catalog.models = [...openAIModels];
    const r = new Runtime({dir: ':memory:', provider});
    t.after(() => r.close());
    const s = await r.wait(
      r.start({...options, mission: '集会の案内文を書いてください。', allowJoins: true, ...config})
    );
    assert.equal(s.status, 'completed');
    const manager = chats.find(c => c.task === 'T4');
    assert.equal(manager?.model, config.budget === 3000000 ? 'gpt-6.3-astra' : 'gpt-6.2-sol');
    for (const task of ['Q1', 'U1']) {
      const review = chats.find(c => c.task === task);
      assert.equal(review?.model, manager?.model);
      assert.equal(review?.effort, 'high');
    }
    assert.equal(chats.find(c => c.task === 'A1')?.effort, 'low');
    assert.ok(chats.some(c => c.task === 'REPORTER' && c.schema.properties.document));
    assert.ok(s.cost <= s.plan.config.budget && !s.reserved);
  }
});

test('複数人の利用者評価は見積もりと同じ候補で行い、計画・統合・執筆の水準を保ちます', async t => {
  for (const [budget, model] of [
    [1400000, 'gpt-6.2-sol'],
    [1425699, 'gpt-6.2-sol'],
    [1425700, 'gpt-6.2-sol'],
    [1550000, 'gpt-6.2-sol'],
    [3000000, 'gpt-6.3-astra']
  ] as const) {
    const {provider, chats} = await fakeProvider();
    provider.catalog.models = [...openAIModels];
    const r = new Runtime({
      dir: ':memory:',
      provider,
      runner: async () => [{name: '確認', ok: true}],
      inspectUser: async () => Array.from({length: 5}, (_, i) => ({name: '操作 ' + i, ok: true}))
    });
    t.after(() => r.close());
    const opts = {
      mission: 'スマホの使いやすさを利用者視点で評価できるタスク管理アプリを作成してください。',
      languageRoles: true,
      budget,
      iterations: 1
    };
    const preview = r.preview(opts);
    assert.equal(preview.budgetEstimate?.userReview?.count, 2);
    assert.equal(preview.budgetEstimate?.userReview?.model, model);
    const document = budget >= 1425700;
    assert.equal(!!preview.officers?.find(o => o.role === 'Reporter')?.document, document);
    const s = await r.wait(r.start(opts));
    assert.equal(s.status, 'completed');
    for (const task of ['U1', 'U2', 'T1', 'T4', 'REPORTER']) {
      const call = chats.find(c => c.task === task);
      assert.equal(call?.model, task.startsWith('U') ? model : 'gpt-6.3-astra');
      assert.equal(call?.effort, 'high');
    }
    assert.equal(
      chats.some(c => c.task === 'REPORTER' && c.schema.properties.document),
      document
    );
    assert.ok(s.cost <= budget && !s.reserved);
  }
});
