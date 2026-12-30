import assert from 'node:assert/strict';
import test from 'node:test';
import {dashboard} from '../fixtures/dashboard.ts';
import {counter} from '../fixtures/artifact-fixture.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

test('Fleet Pipeline で共有ツールの作成・独立査読・配布と各担当への質問先を確認します', async t => {
  const toolRequest = {
    name: 'double',
    purpose: '整数を2倍します。',
    examples: [
      {input: '1', expected: '2'},
      {input: '2', expected: '4'}
    ]
  };
  const {provider} = await fakeProvider(undefined, {
    T1: {...counter.T1, toolRequest},
    maker: {name: 'double', hypothesis: '整数を2倍します。', command: "jq '. * 2' input.json"},
    check: {verdict: 'approve', note: '依頼に合っています。', input: '3', expected: '6'}
  });
  const {page, runtime, base} = await dashboard(t, {provider, pace: 0, inspectUser: async () => []});
  const state = await runtime.wait(
    runtime.start({
      mission: '来場者を数えるカウンターのアプリを作ってください。追加の査読は不要です。',
      budget: 1000000,
      languageRoles: true,
      iterations: 1
    })
  );
  assert.equal(state.status, 'completed');
  assert.ok(state.plan.tasks.find(t => t.id === 'V1')?.receipt?.passed);
  await page.goto(base + '/?run=' + state.id);
  await page.locator('#node-toolMaker1').waitFor();
  assert.equal(await page.locator('#nodes [data-role="ToolMaker"]').count(), 1);
  assert.equal(await page.locator('#node-undefined').count(), 0);
  assert.match(await page.innerText('#legend'), /Verifier \/ 検証担当 ×2/);
  assert.match(await page.innerText('#node-reviewer'), /成果物と要件の照合[\s\S]*Verifier 1\/2/);
  assert.match(await page.innerText('#node-toolVerifier1'), /共有ツールの独立検査[\s\S]*Verifier 2\/2/);
  assert.match(await page.innerText('#instances'), /共通担当 4 個体/);
  for (const [id, target, title] of [
    ['router', 'Router', 'Router'],
    ['reviewer', 'Verifier', 'Verifier'],
    ['toolMaker1', 'agent:tool-maker', 'ToolMaker'],
    ['toolVerifier1', 'agent:tool-verifier', 'Verifier']
  ]) {
    const node = page.locator('#node-' + id);
    assert.match(await node.locator('.node-title').innerText(), new RegExp(title));
    if (id.startsWith('tool')) {
      const task = state.plan.tasks.find(t => t.id === (id === 'toolMaker1' ? 'M1' : 'V1'));
      assert.equal(await node.locator('.effort-line .generation-model').innerText(), task?.model);
    }
    await node.locator('.node-select').click();
    const detail = await page.innerText('#details');
    if (id.startsWith('tool')) assert.match(detail, /対象ツール.*double/);
    if (id === 'reviewer') assert.match(detail, /依頼と検査結果を照合/);
    assert.doesNotMatch(detail, /jq '/);
    await page.click('#details .ask-member');
    await page.locator('#sendQuestion:enabled').waitFor();
    assert.equal(await page.inputValue('#questionTarget'), target);
    await page.click('#closeReport');
  }
});

test(
  '処理中の Manager に参加を指示すると、再開後の Fleet Pipeline に ToolMaker と検査担当を表示します',
  {timeout: 25000},
  async t => {
    const toolRequest = {
      name: 'double',
      purpose: '2倍の値を返します。',
      previous: '',
      feedback: '',
      examples: [
        {input: '1', expected: '2'},
        {input: '2', expected: '4'}
      ]
    };
    const {provider, chats} = await fakeProvider(undefined, {
      maker: {name: 'double', hypothesis: '整数を2倍します。', command: "jq '. * 2' input.json"},
      check: {verdict: 'approve', note: '依頼に合っています。', input: '3', expected: '6'}
    });
    const instruction = 'ToolMakerも参加させて';
    const reached = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    const complete = provider.complete.bind(provider);
    provider.complete = async call => {
      if (call.task === 'T2') {
        reached.resolve();
        await resume.promise;
      }
      const result = await complete(call);
      if (call.task === 'T1' && call.prompt?.includes(instruction))
        result.text = JSON.stringify({...counter.T1, toolRequest});
      return result;
    };
    const {page, runtime, base} = await dashboard(t, {provider, pace: 35, inspectUser: async () => []});
    const budget = 1000000;
    const id = runtime.start({
      mission: '来場者を数えるカウンターのアプリを作ってください。追加の査読は不要です。',
      strategy: 'hierarchical',
      budget,
      languageRoles: true,
      iterations: 1
    });
    try {
      await Promise.race([
        reached.promise,
        runtime.wait(id).then(s => {
          throw Error(s.status);
        })
      ]);
      await page.goto(base + '/?run=' + id);
      assert.equal(await page.locator('#nodes [data-role="ToolMaker"]').count(), 0);
      await page.click('#node-lead .node-instruct');
      await page.locator('#interventionDialog[open]').waitFor();
      assert.equal(await page.inputValue('#target'), 'lead');
    } finally {
      resume.resolve();
    }
    await page.locator('#resume:enabled').waitFor();
    await page.fill('#message', instruction);
    await page.click('#steer');
    await page.locator('#interventionNotice').filter({hasText: 'Manager'}).waitFor();
    await page.click('#resume');
    await page.locator('#node-toolMaker1').waitFor();
    // The independent check replays the ToolMaker's program in two
    // isolated workers. Only time the result display once it has finished.
    await runtime.wait(id);
    await page.locator('#result').waitFor();
    const {state, events} = runtime.read(id);
    assert.equal(state.status, 'completed');
    assert.equal(state.rev, 2);
    assert.equal(state.reserved, 0);
    assert.equal(state.plan.config.budget, budget);
    assert.ok(events.every(e => e.total + e.reserved <= budget));
    const route = [
      'steer',
      'replan',
      'tool_proposed',
      'tool_requested',
      'role_joined',
      'tool_staged',
      'tool_published'
    ];
    assert.deepEqual(
      events.filter(e => route.includes(e.type)).map(e => e.type),
      route
    );
    const designs = chats.filter(c => c.task === 'T1');
    assert.equal(designs.length, 2);
    assert.match(designs[1].prompt, /具体的な依頼を必ず/);
    assert.ok(designs[1].schema.properties.toolRequest.properties.examples);
    assert.equal(await page.locator('#nodes [data-role="Manager"]').count(), 1);
    assert.equal(await page.locator('#nodes [data-role="ToolMaker"]').count(), 1);
    assert.match(await page.innerText('#node-toolMaker1'), /途中参加/);
    assert.match(await page.innerText('#node-toolVerifier1'), /独立検査/);
    assert.match(await page.innerText('#joinSummary'), /ToolMaker/);
    await page.click('#node-toolMaker1 .node-select');
    assert.match(await page.innerText('#details'), /double/);
  }
);
