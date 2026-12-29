import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';

test('監査と残予算の確認で質問の送信処理やモデル SDK を読み込みません', async t => {
  const loaded = new Set<string>();
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context);
      if (specifier === '@openai/agents-core' || resolved.url.endsWith('/runtime/consultations.ts'))
        loaded.add(specifier);
      return resolved;
    }
  });
  t.after(() => hooks.deregister());
  await import('../../src/agents/audit.ts');
  await import('../../src/agents/observer.ts');
  assert.deepEqual([...loaded], []);
});

test('質問の予約は質問費に含めて一度だけ差し引き、作業の予約と確定額を保持します', async () => {
  const {createRun} = await import('../../src/runtime/state.ts');
  const {plan} = await import('../../src/planning/planner.ts');
  const {workBudget} = await import('../../src/runtime/consultations.ts');
  const ledger = await import('../../src/shared/question-ledger.ts');
  assert.equal(ledger.workBudget, workBudget);
  const {auditBatch} = await import('../../src/agents/audit.ts');
  const {observe, observerAnswer} = await import('../../src/agents/observer.ts');
  const s = createRun(plan({strategy: 'hierarchical', budget: 50000, iterations: 1}), 'budget', 0);
  s.cost = 48000;
  s.reserved = 1500;
  assert.equal(workBudget(s), 50000);
  assert.equal(auditBatch(s, []).remaining, 500);
  for (const [spent, held, expected] of [
    [500, 400, 0],
    [150, 0, 350],
    [510, 10, -10]
  ]) {
    s.questionUsage = {count: 2, pending: held ? 1 : 0, spent, held};
    const original = structuredClone(s);
    assert.equal(workBudget(s), 50000 - spent);
    const audit = auditBatch(s, []);
    const advice = observe(s);
    const report = observerAnswer(s, undefined, []);
    assert.equal(audit.remaining, expected);
    assert.equal(audit.stop, expected < 0 ? 'budget' : null);
    assert.equal(advice.budget, 50000 - spent);
    assert.equal(advice.remaining, expected);
    assert.equal(report.budget, 50000);
    assert.equal(report.questionCost, spent);
    assert.equal(report.remaining, expected);
    assert.equal(report.spent, s.cost);
    assert.equal(report.reserved, s.reserved);
    assert.deepEqual(s, original);
  }
});
