import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';

test('Worker の編成を読むだけで監査の実行・モデル呼び出し・予測データ処理を読み込みません', async t => {
  const loaded = new Set<string>();
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context);
      loaded.add(specifier === '@openai/agents-core' ? specifier : resolved.url);
      return resolved;
    }
  });
  t.after(() => hooks.deregister());
  await import('../../src/fleet/worker-team.ts');
  assert.equal(loaded.has('@openai/agents-core'), false);
  for (const path of ['agents/observer.ts', 'runtime/consultations.ts', 'tools/computation/prediction/data.ts']) {
    assert.equal(loaded.has(new URL('../../src/' + path, import.meta.url).href), false, path);
  }
});

test('再編時は保存済みの監査方針を引き継ぎ、依存と実行順を編成時点の値で記録します', async () => {
  const {plan} = await import('../../src/planning/planner.ts');
  const {strategyBrief} = await import('../../src/agents/observer.ts');
  assert.equal(strategyBrief, (await import('../../src/fleet/strategy-brief.ts')).strategyBrief);
  const original = plan({strategy: 'hierarchical', budget: 1_000_000});
  assert.ok(original.observer);
  const policy = original.observer.budgetPolicy;
  policy.manualPatience = 7;
  // The first saved policies did not yet specify repairPatience.
  Reflect.deleteProperty(policy, 'repairPatience');
  original.config.iterations = null;
  original.observer.workerLimit = 2;
  original.observer.workerApproaches = ['案 A', '案 B'];
  const owner = original.tasks.find(t => t.id === 'T3');
  assert.ok(owner);
  owner.deps = ['T1'];
  owner.after = ['T2'];
  const before = structuredClone(original);
  const brief = strategyBrief(original);
  assert.deepEqual(original, before);
  assert.deepEqual(brief.budgetPolicy, policy);
  assert.equal(brief.workerLimit, 2);
  assert.match(brief.focus.join(' '), /7 回続けて/);
  owner.deps.push('extra');
  owner.after.push('later');
  original.observer.workerApproaches.reverse();
  const recorded = brief.tasks.find(t => t.id === owner.id);
  assert.deepEqual(recorded?.deps, ['T1']);
  assert.deepEqual(recorded?.after, ['T2']);
  assert.deepEqual(brief.workerApproaches, ['案 A', '案 B']);
  assert.equal(strategyBrief(plan({strategy: 'single'})).allowJoins, false);
});
