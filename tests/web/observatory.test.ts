import assert from 'node:assert/strict';
import test from 'node:test';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {loadProvider} from '../../src/models/provider.ts';
import {plan} from '../../src/planning/planner.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {activity, fileUrl, instanceGraph, members, project} from '../../web/fleet/observatory.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider, requestBody, type ChatRequest} from '../fixtures/research-fixture.ts';
import {useLocalData} from '../fixtures/local-data.ts';

useLocalData();

test('全構造で役割名を固定し、旧名を含む履歴を変更せずに再表示します', () => {
  for (const strategy of Object.keys(taxonomy.structures)) {
    const p = plan({strategy});
    const {nodes} = project(p, []);
    for (const n of Object.values(nodes).filter(n => n.role !== 'Result')) {
      const role = n.instance?.role ?? n.role;
      assert.equal(n.title, role + ' / ' + taxonomy.roles[role].name, strategy + ' ' + n.id);
      if (n.task) assert.equal(n.task.label, n.title);
    }
  }
  const p = plan({
    mission: '検証標本のデータセットで最高性能を目指してください。',
    budget: 0,
    strategy: 'hierarchical'
  });
  const task = p.tasks.find(t => t.agent === 'predictor'),
    instance = p.formation.instances.find(i => i.id === 'predictor');
  assert.ok(task && instance);
  task.label = instance.label = 'Model Analyst';
  const {nodes} = project(p, []);
  for (const node of [nodes.data, nodes.advisor]) assert.equal(node.title, 'Analyst / 分析担当');
  assert.equal(nodes.ui.title, 'Worker / 専門実行担当');
  assert.equal(expectValue(members(p).find(i => i.id === 'predictor')).label, 'Analyst / 分析担当');
  assert.equal(task.label, 'Model Analyst');
  assert.equal(instance.label, 'Model Analyst');
});

test('命題に応じて予算を見積もり、反復なし・手動上限・対象外を区別する', () => {
  const standard = plan();
  const compact = plan({mission: '既存のタスク管理ツールに優先度の絞り込みだけを追加'});
  const extra = plan({mission: '緊急の優先度を使え、優先度で絞り込めるタスク管理'});
  assert.ok(compact.config.budget < standard.config.budget);
  assert.ok(standard.config.budget < extra.config.budget);
  for (const p of [standard, compact, extra]) {
    assert.ok(p.budgetEstimate);
    const {initial, retry, recommended} = p.budgetEstimate;
    assert.equal(initial, p.estimate);
    assert.equal(recommended, Math.ceil((initial + retry) / 100) * 100);
    assert.equal(p.config.budget, recommended);
    assert.equal(p.config.budgetMode, 'auto');
  }
  assert.equal(expectValue(plan({iterations: 1}).budgetEstimate).retry, 0);
  const fixed = plan({budget: 7000});
  assert.equal(fixed.config.budget, 7000);
  assert.equal(fixed.config.budgetMode, 'manual');
  assert.deepEqual(fixed.budgetEstimate, standard.budgetEstimate);
  assert.ok(plan({budget: 0}).issues.length > 0);
  for (const budget of [-1, 1.5, null, 10000001]) assert.throws(() => plan({budget: budget as number}));
  for (const strategy of Object.keys(taxonomy.structures)) {
    const p = plan({strategy});
    assert.ok(p.budgetEstimate);
    assert.ok(p.budgetEstimate.initial > 0);
    assert.equal(p.config.budget, p.budgetEstimate.recommended);
  }
});

test('予算の見積もりは課金を伴わず、各モデルの予約額と価格を反映する', async () => {
  let calls = 0;
  const api = await loadProvider(
    () => 'fake',
    async url => {
      assert.ok(url.endsWith('/models'));
      calls++;
      return Response.json({data: [{id: 'gpt-6.2-sol'}, {id: 'gpt-6-luna'}, {id: 'gpt-6.3-astra'}]});
    }
  );
  const p = plan({}, taxonomy.agents, api.catalog);
  const expensive = plan({model: 'gpt-6.3-astra'}, taxonomy.agents, api.catalog);
  assert.equal(calls, 1);
  assert.ok(p.budgetEstimate);
  assert.ok(p.budgetEstimate.initial > p.estimate);
  assert.ok(expensive.config.budget > p.config.budget);
  const changed = plan(
    {...p.config, mission: 'タスク管理アプリに緊急と優先度の絞り込みを追加'},
    taxonomy.agents,
    api.catalog
  );
  assert.ok(changed.budgetEstimate);
  const fresh = plan({mission: changed.config.mission}, taxonomy.agents, api.catalog);
  assert.ok(expectValue(fresh.budgetEstimate).recommended > p.config.budget);
  assert.ok(changed.budgetEstimate.recommended <= p.config.budget);
  assert.equal(changed.tasks[0].model, 'gpt-6.2-sol');
  assert.equal(changed.config.budget, p.config.budget);
});

test('判定専用の候補を生成と併用し、未対応なら生成だけを実行する', async () => {
  const base = {id: 'gpt-6.2-sol', quality: 3, input: 1, output: 1};
  const fast = {...base, id: 'fast', decisionOnly: true, decisions: true, input: 2};
  const catalog = {source: 'fixture', live: true, models: [base, fast]};
  const {tasks} = plan({}, taxonomy.agents, catalog);
  assert.deepEqual(
    tasks.map(t => t.model),
    [base.id, base.id, base.id, base.id, 'code']
  );
  assert.ok(tasks.filter(t => t.quality).every(t => expectValue(t.models?.decision).model === 'fast'));
  const fallback = plan({}, taxonomy.agents, {...catalog, models: [base]});
  assert.equal(fallback.tasks[2].system, 'system2');
  assert.ok(fallback.tasks[2].models);
  assert.equal(fallback.tasks[2].models.decision, undefined);
  const openai = await loadProvider(
    () => 'fake',
    async (url, init) => {
      if (url.endsWith('/models')) return Response.json({data: [{id: 'gpt-6.2-sol'}]});
      assert.equal(requestBody<ChatRequest>(init).reasoning_effort, 'low');
      return Response.json({choices: [{message: {content: '{}'}}]});
    }
  );
  const task = plan({}, taxonomy.agents, openai.catalog).tasks[2];
  assert.equal(task.system, 'system2');
  assert.ok(openai.complete);
  await openai.complete({model: expectValue(task.model), system: task.system, task: 'T3'});
});

test('イベントの再生位置ごとに通信元、版、トークン、費用を復元する', async t => {
  let n = 0;
  const {provider} = await fakeProvider();
  const runtime = new Runtime({
    dir: ':memory:',
    provider,
    inspectUser: async () => Array(5).fill({name: '確認', ok: true}),
    runner: async () => [{name: '保持', target: 'T3', ok: ++n > 1}]
  });
  t.after(() => runtime.close());
  const s = await runtime.wait(runtime.start());
  const {events} = runtime.read(s.id);
  const before = JSON.stringify(events);
  for (let i = 0; i <= events.length; i++) {
    const seen = events.slice(0, i),
      current = seen.at(-1);
    const frame = project(s.plan, seen);
    for (const [key, total] of [
      ['input', 'inputTotal'],
      ['output', 'outputTotal'],
      ['cost', 'total']
    ] as const) {
      assert.equal(
        Object.values(frame.nodes).reduce((sum, node) => sum + node[key], 0),
        current?.[total] || 0
      );
    }
    for (const pipe of frame.pipes)
      for (const transfer of pipe.transfers) {
        assert.ok(transfer.e.seq <= i);
        assert.ok(transfer.files.every(f => f.source.seq < transfer.e.seq));
      }
    if (i < events.length) assert.equal(frame.nodes.output.artifacts.length, 0);
  }
  const frame = project(s.plan, events);
  const transfer = (id: string) => expectValue(frame.pipes.find(p => p.id === id)).transfers.at(-1);
  assert.equal(expectValue(transfer('data-merge')).files[0].source.iteration, 2);
  assert.equal(expectValue(transfer('ui-merge')).files[0].source.iteration, 1);
  assert.match(fileUrl(expectValue(transfer('ui-merge')).files[0]), /\/1\/1\/artifact.txt$/);
  assert.deepEqual(
    expectValue(transfer('merge-reviewer')).files.map(f => f.name),
    ['artifact.txt', 'criteria.json']
  );
  const returned = expectValue(transfer('reviewer-observer')).e;
  assert.equal(returned.type, 'retry');
  assert.equal(activity(returned).id, 'data');
  assert.equal(activity({...returned, targets: ['T1']}).id, 'lead');
  assert.equal(activity({...returned, targets: ['U1', 'U2']}).id, 'observer');
  assert.deepEqual(activity({...returned, targets: ['T2'], phase: 'enhancement'}), {id: 'ui', action: 'IMPROVE'});
  assert.ok(!frame.nodes.router.feed.some(row => row.e?.type === 'retry'));
  assert.equal(JSON.stringify(events), before);
  const legacy = project(
    s.plan,
    events.map(({inputs, ...event}) => event)
  );
  const retry = expectValue(legacy.pipes.find(p => p.id === 'data-merge')).transfers.at(-1);
  assert.ok(retry);
  assert.match(retry.summary, /依存関係から復元/);
  assert.equal(retry.files[0].source.iteration, 2);
});

test('全編成でカードと個体が1対1になり、兼務の工程と外向きの受け渡しを漏れなく残します', () => {
  const plans = Object.keys(taxonomy.structures).map(strategy => plan({strategy}));
  plans.push(
    plan({mission: '既存のタスク管理ツールに優先度の絞り込みだけを追加', strategy: 'hierarchical'}),
    plan({mission: 'Web検索してタスク管理ツールを開発してください', strategy: 'single'}),
    plan({mission: 'Researcher 3名で Web 検索して最新の仕様を調査'})
  );
  for (const p of plans) {
    const frame = project(p, []);
    const {cards, owner, routes} = instanceGraph(frame);
    const roster = members(p);
    const identities = Object.values(cards).flatMap(n => (n.instance ? [n.instance.id] : []));
    assert.deepEqual(identities.sort(), roster.map(i => i.id).sort(), p.resolved);
    for (const instance of roster) {
      const card = Object.values(cards).find(n => n.instance?.id === instance.id);
      assert.ok(card);
      assert.deepEqual(card.steps.map(n => expectValue(n.task).id).sort(), instance.tasks.toSorted(), instance.id);
      for (const step of card.steps) assert.equal(owner[step.id], card.id);
    }
    assert.equal(new Set(routes.map(r => r.id)).size, routes.length);
    assert.ok(
      routes.every(r => r.from !== r.to && r.parts.every(p => owner[p.from] === r.from && owner[p.to] === r.to))
    );
    assert.deepEqual(
      routes.flatMap(r => r.parts.map(p => p.id)).sort(),
      frame.pipes
        .filter(p => owner[p.from] !== owner[p.to])
        .map(p => p.id)
        .sort()
    );
    if (p.resolved === 'single') assert.equal(identities.length, 1);
    if (p.resolved === 'market') assert.notEqual(owner.lead, owner.merge);
    if (p.resolved === 'hierarchical' && frame.nodes.lead) assert.equal(owner.lead, owner.merge);
  }
});

test('兼務中は稼働工程を自動選択し、明示した工程の履歴と個体全体の使用量を一緒に表示します', async t => {
  const r = new Runtime({dir: ':memory:', runner: async () => [{name: '動作', target: 'T2', ok: true}]});
  t.after(() => r.close());
  const s = await r.wait(
    r.start({strategy: 'hierarchical', budget: 200000, fault: false, iterations: 1, allowJoins: false})
  );
  const {events} = r.read(s.id);
  const start = events.find(e => e.task === 'T4' && e.type === 'start');
  assert.ok(start);
  const partial = project(s.plan, events.slice(0, start.seq));
  assert.equal(instanceGraph(partial, {node: 'lead'}).cards.lead.step, 'merge');
  const selected = instanceGraph(partial, {node: 'lead', pinned: true}).cards.lead;
  assert.equal(selected.step, 'lead');
  assert.equal(selected.active, true);
  const frame = project(s.plan, events);
  const use = events.filter(e => e.type === 'usage' && e.instance === 'lead');
  assert.deepEqual(new Set(use.map(e => e.task)), new Set(['T1', 'T4']));
  for (const node of ['lead', 'merge']) {
    const {cards} = instanceGraph(frame, {node, pinned: true});
    assert.equal(cards.lead.step, node);
    assert.equal(cards.merge, undefined);
    for (const key of ['input', 'output', 'cost'] as const)
      assert.equal(
        cards.lead[key],
        use.reduce((n, e) => n + expectValue(e[key]), 0)
      );
  }
});
