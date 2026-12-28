import assert from 'node:assert/strict';
import test from 'node:test';
import {dashboard} from '../fixtures/dashboard.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

test('シェルを使った回答が3回とも検査に失敗すると、実績に0/3と表示して次の自動選択から外します', async t => {
  const sections = ['一つ目', '二つ目', '三つ目'].map(body => ({heading: body, body}));
  const {provider} = await fakeProvider(undefined, {
    T1: {title: '提案', summary: '条件を確認しました。', points: ['3件を提示します。']},
    T2: {sections},
    T3: {points: ['件数を確認しました。']},
    T4: {title: '回答', summary: '提案をまとめました。', sections: sections.slice(0, 2)}
  });
  const {runtime, base, page} = await dashboard(t, {provider, pace: 0});
  const options = {
    mission: '毎日の習慣のアイデアを3つ提案してください。',
    budget: 1000000,
    iterations: 1,
    allowJoins: false
  };
  const complete = provider.complete;
  const history = () => runtime.observations.history(provider.catalog).filter(h => h.cap === 'cap.merge');
  const interim: number[] = [];
  provider.complete = async call => {
    if (call.task === 'T4') {
      if (call.shell)
        return {
          input: 21,
          output: 18,
          shellCall: {
            id: 'count',
            arguments: JSON.stringify({command: 'jq length /work/input.json', input: '[1,2]', toolId: ''})
          }
        };
      interim.push(history().find(h => h.api === 'responses')?.count ?? 0);
    }
    return complete(call);
  };
  let cost = 0;
  for (let i = 0; i < 3; i++) {
    const s = await runtime.wait(runtime.start(options));
    assert.equal(s.status, 'limit');
    assert.ok(s.reports.some(c => c.target === 'T4' && !c.ok && c.name.includes('3 件')));
    const {events} = runtime.read(s.id);
    const charges = events.filter(e => e.type === 'usage' && e.task === 'T4' && e.purpose === 'generation');
    assert.equal(charges.length, 2);
    cost += charges.reduce((n, e) => n + (e.cost ?? 0), 0);
    assert.equal(
      s.cost,
      events.filter(e => e.type === 'usage').reduce((n, e) => n + (e.cost ?? 0), 0)
    );
    assert.equal(s.reserved, 0);
  }
  await page.goto(base);
  await page.click('#catalogButton');
  const row = page.locator('#statistics tr').filter({hasText: 'cap.merge'}).filter({hasText: 'Responses API'});
  assert.equal(await row.locator('td').nth(5).innerText(), '0 / 3');
  assert.equal(await row.locator('td').nth(7).innerText(), '141 / 63');
  assert.deepEqual(interim, [0, 1, 2]);
  const generation = history().find(h => h.api === 'responses');
  assert.ok(generation);
  assert.equal(generation.cost, cost);
  assert.equal(generation.metered, 3);
  assert.equal(history().find(h => h.api === 'decisions')?.passed, 3);
  const original = provider.catalog.models.find(m => m.id === generation.model);
  assert.ok(original);
  provider.catalog.models.push({...original, id: 'gpt-6.3-astra'});
  const candidate = runtime.preview(options).tasks.find(t => t.id === 'T4');
  const rejected = candidate?.ranking?.find(r => r.id === generation.model);
  assert.ok(rejected?.reasons.includes('直近の合格率が50%未満'));
  assert.equal(candidate?.model, 'gpt-6.3-astra');
  const pinned = runtime.preview({...options, model: generation.model}).tasks.find(t => t.id === 'T4');
  assert.equal(pinned?.model, generation.model);
});
