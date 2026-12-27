import assert from 'node:assert/strict';
import test from 'node:test';
import type {AgentConfig, Registry} from '../../src/contracts/index.ts';
import {agentRegistry, loadRegistry, validateRegistry} from '../../src/fleet/registry.ts';
import {expectValue} from '../fixtures/assertions.ts';

const base = loadRegistry();
function checkEdit(change: (data: Registry) => void, expected: RegExp) {
  const edited = structuredClone(base);
  change(edited);
  assert.throws(() => validateRegistry(edited), expected);
}

test('分類の編集ミスをファイル名、項目、参照 ID 付きで報告する', () => {
  checkEdit(t => t.structures.market.roles.push('Bider'), /fleet-strategy.yaml structures.market.roles.*Bider/);
  checkEdit(t => (t.structures.market.researchTo = 'Manager'), /market.researchTo/);
  checkEdit(t => (t.structures.matrix.workAs = []), /matrix.workAs/);
  checkEdit(t => (t.structures.team.workAs = ['Delegate']), /team.workAs/);
  checkEdit(t => (t.structures.market.mergeAs = 'Observer'), /market.mergeAs/);
  checkEdit(t => (t.structures.swarm.stage = 'design'), /swarm.stage/);
  for (const n of [6, -1, 1.5, '2'])
    checkEdit(t => Reflect.set(t.roles.Observer.budget, 'manualPatience', n), /budget.manualPatience/);
  for (const n of [0, 21, 1.5, '5'])
    checkEdit(t => Reflect.set(t.roles.Observer.budget, 'repairPatience', n), /budget.repairPatience/);
  for (const n of [0, 86401, 1.5, '600'])
    checkEdit(t => Reflect.set(t.roles.Observer.budget, 'defaultSeconds', n), /budget.defaultSeconds/);
  checkEdit(t => (t.roles.Observer.sources = ['missing']), /roles.Observer.sources.*missing/);
  checkEdit(t => Reflect.deleteProperty(t.roles.Observer, 'budget'), /roles.Observer.budget.reviews/);
  checkEdit(t => (t.roles.Observer.budget.reviews = ['Advisor']), /roles.Observer.budget.reviews/);
  checkEdit(t => (t.roles.Observer.budget.reviews = ['Reviewer', 'Reviewer']), /roles.Observer.budget.reviews/);
  checkEdit(t => (t.roles.Observer.budget.adviseAfter = 0), /roles.Observer.budget.adviseAfter/);
  checkEdit(t => (t.roles.Observer.budget.repairReservePercent = 101), /roles.Observer.budget.repairReservePercent/);
  checkEdit(
    t => Reflect.set(t.roles.Observer.budget, 'recheckAfterSettlement', 'false'),
    /roles.Observer.budget.recheckAfterSettlement/
  );
  checkEdit(t => Reflect.set(t.roles.Observer.budget, 'unknown', 1), /roles.Observer.budget.unknown/);
  for (const value of [-1, 6, 1.5, '2'])
    checkEdit(t => Reflect.set(t.roles.Observer.budget, 'improvementPasses', value), /budget.improvementPasses/);
  for (const value of [-1, 101, 1.5, '90'])
    checkEdit(t => Reflect.set(t.roles.Observer.budget, 'improvementTarget', value), /budget.improvementTarget/);
  for (const value of [0, 6, 1.5, '2'])
    checkEdit(t => Reflect.set(t.roles.UserReviewer.fuzzy, 'trials', value), /UserReviewer.fuzzy.trials/);
  for (const value of [101, -1, 1.5])
    checkEdit(t => (t.roles.UserReviewer.fuzzy.threshold = value), /UserReviewer.fuzzy.threshold/);
  checkEdit(t => Reflect.set(t.roles.UserReviewer.fuzzy, 'typo', 1), /UserReviewer.fuzzy.typo/);
  checkEdit(t => (t.sources.research.url = 'file:///example'), /sources.research.url/);
  checkEdit(t => Reflect.deleteProperty(t.commonRoles, 'onDemand'), /commonRoles.onDemand/);
  checkEdit(t => (t.commonRoles.always = ['Observer']), /commonRoles.*Reporter/);
  checkEdit(t => (t.roles.Reporter.actor = 'agent'), /commonRoles.*Reporter/);
  checkEdit(t => (t.concepts['cap.produce'].parent = 'cap.author'), /cap.produce.parent.*循環/);
  checkEdit(
    t => expectValue(t.concepts['cap.research'].requires).push('cap.missing'),
    /cap.research.requires.*cap.missing/
  );
});

test('役割と実行者の権限・兼務・設定の取り違えを実行前に検出する', () => {
  checkEdit(t => (t.agents.lead.role = 'Observer'), /agents.yaml roles.Observer.executors.lead.role.*Observer/);
  checkEdit(t => expectValue(t.agents.solo.also).push('CitationChecker'), /executors.solo.also.*分離/);
  checkEdit(t => t.agents.researcher.skills.pop(), /executors.researcher.skills.*cap.citation/);
  checkEdit(t => t.agents.author.allow.push('../data.txt'), /executors.author.allow/);
  checkEdit(t => Reflect.set(t.instances.researcher.perspectives[0], 'cues', null), /roles.Researcher.instances/);
  checkEdit(t => delete t.routing['cap.merge'], /model-policy.yaml routing.cap.merge/);
  checkEdit(t => t.roleDefaults.roles.push('Unknown'), /roleDefaults.roles.*Unknown/);
  checkEdit(t => t.roleDefaults.models.push('unknown'), /roleDefaults.models.*unknown/);
  checkEdit(t => t.roleDefaults.models.push(t.roleDefaults.models[0]), /roleDefaults.models.*重複/);
  checkEdit(t => (t.roleDefaults.effort = 'unknown'), /roleDefaults.effort/);
  checkEdit(t => (t.catalog.models[0].efforts = ['bad']), /catalog.models.mock-light.efforts/);
  assert.equal(validateRegistry(base), base);
});

test('個体の分担、モデル選択と見積もりの誤りを起動時に検出します', () => {
  const labels = /roles.Worker.instances.approaches/;
  checkEdit(t => t.instances.worker.approaches.pop(), labels);
  checkEdit(t => (t.instances.worker.approaches[1] = t.instances.worker.approaches[0]), labels);
  for (const invalid of ['', '改行\nあり', 'あ'.repeat(41)])
    checkEdit(t => (t.instances.worker.approaches[0] = invalid), labels);
  checkEdit(t => delete t.routing['cap.inspectTool'], /routing.cap.inspectTool/);
  checkEdit(t => delete t.routing['cap.fit'], /routing.cap.fit/);
  checkEdit(t => (t.routing['cap.fit'].targetModels = ['typo']), /routing.cap.fit.targetModels.*typo/);
  checkEdit(t => Reflect.set(t.routing['cap.fit'], 'targetModel', []), /routing.cap.fit.targetModel.*未定義/);
  checkEdit(t => (t.routing['cap.fit'].targetModels = Array(2).fill(t.roleDefaults.models[0])), /targetModels.*重複/);
  checkEdit(t => t.roleDefaults.roles.push('Observer'), /roleDefaults.roles.*重複/);
  checkEdit(t => delete t.planning.study, /planning.study.name/);
  checkEdit(t => (t.planning.design.skill = 'missing'), /planning.design.skill.*missing/);
  checkEdit(t => (t.planning.merge.quality = 0), /planning.merge.quality/);
  checkEdit(t => (t.planning.general.output = -1), /planning.general.output/);
});

test('agents.yaml の実行者は親の役割を継承し、同じ ID の重複や役割の上書きを拒否します', () => {
  const profile = {skills: ['cap.author'], allow: ['artifact.txt']};
  const worker = {name: '専門実行担当', instances: {max: 2}, executors: {author: profile}};
  const profiles = (roles: object) =>
    agentRegistry({roles: roles as AgentConfig['roles'], capabilities: {}, roleGroups: {}});
  const registry = profiles({Worker: worker, UserReviewer: {instances: {max: 3}}});
  assert.deepEqual(registry.roles.Worker, {name: worker.name, actor: 'agent'});
  assert.deepEqual(registry.agents.author, {role: 'Worker', ...profile});
  assert.deepEqual(registry.instances, {'user-reviewer': {max: 3}, worker: {max: 2}});
  assert.throws(() => profiles({Worker: worker, Reviewer: worker}), /roles.Reviewer.executors.author.*重複/);
  assert.throws(
    () => profiles({Worker: {executors: {ui: {...profile, role: 'Manager'}}}}),
    /roles.Worker.executors.ui/
  );
  for (const max of [1, 3, 10]) assert.equal(profiles({Worker: {instances: {max}}}).instances.worker.max, max);
  for (const max of [0, 11, 1.5, '1'])
    assert.throws(() => profiles({Worker: {instances: {max}}}), /roles.Worker.instances.max/);
  checkEdit(t => (t.instances.worker.max = 11), /roles.Worker.instances.max/);
  assert.throws(() => profiles({UserReviewer: {instances: {max: 4}}}), /roles.UserReviewer.instances.max/);
  checkEdit(
    t => (t.instances.researcher.perspectives[1].name = t.instances.researcher.perspectives[0].name),
    /roles.Researcher.instances/
  );
});

test('fleet-strategy.yaml の優先度、同期方法、独立案の通信条件を検証します', () => {
  for (const value of [-1, 100, 2.5, '5']) {
    checkEdit(t => Reflect.set(t.dispatch, 'aging', value), /fleet-strategy.yaml dispatch.aging/);
    checkEdit(t => Reflect.set(t.dispatch.priority, 'advice', value), /dispatch.priority.advice/);
  }
  checkEdit(t => delete t.dispatch.priority.review, /dispatch.priority/);
  checkEdit(t => (t.protocols.sequential.sync = 'ignore'), /protocols.sequential.sync/);
  checkEdit(t => (t.protocols.peerReview.exchange = 'global'), /protocols.peerReview.exchange/);
  for (const id of ['single', 'independent'])
    checkEdit(t => t.structures[id].protocols.push('peerReview'), /protocols.*直接交換/);
  checkEdit(t => t.structures.swarm.protocols.push('peerReview'), /protocols.*重複/);
});
