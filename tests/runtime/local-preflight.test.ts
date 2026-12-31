import assert from 'node:assert/strict';
import test from 'node:test';
import {Runtime} from '../../src/runtime/runtime.ts';
import {parseCommand} from '../../src/cli/options.ts';
import {missionInput} from '../../src/server/input.ts';
import {localActions} from '../../src/agents/local-actions.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const simple = '許可した台帳を読み、備品の色を回答してください。';
function request(mission: string, strategy = 'single') {
  const cmd = parseCommand(['mission', '--strategy=' + strategy, '--budget=1', '--seconds=210', '--', mission]);
  return missionInput.parse({
    mission: cmd.mission,
    strategy: cmd.strategy,
    seconds: cmd.seconds,
    budget: cmd.budget,
    mode: 'fleet',
    allowJoins: strategy !== 'single',
    compare: true
  });
}
function probe(mission: string) {
  const calls = {opens: 0, reads: 0};
  const grant = {
    mission,
    open: () => {
      calls.opens++;
      return localActions({
        mission,
        tools: [{kind: 'read', name: 'inspect', signature: ''}],
        limits: {turns: 2, calls: 1, changes: 0},
        plan: {reads: 1, changes: 0, required: ['inspect']},
        select: async () =>
          JSON.stringify({
            outcome: calls.reads ? 'ready' : 'next',
            actions: calls.reads ? [] : [{name: 'inspect', argumentsJson: '{}'}],
            inspection: []
          }),
        invoke: async () => {
          calls.reads++;
          return {ok: true, data: '青', truncated: false};
        }
      });
    }
  };
  return {grant, calls};
}

for (const strategy of ['single', 'hierarchical']) {
  test('見積もり前に計算経路との不一致を通知し、独立した計算の検査を残します ' + strategy, async t => {
    const {provider, chats, decisions, searches} = await fakeProvider();
    const r = new Runtime({dir: ':memory:', provider});
    t.after(() => r.close());
    for (const mission of ['指定した台帳の品目を数えてください。', '次の値の合計を計算してください。\n原文：3, 4, 5']) {
      const config = request(mission, strategy);
      const {grant, calls} = probe(mission);
      const plan = r.preview(config);
      assert.equal(plan.delivery.dynamic, true);
      assert.equal(plan.tasks.find(q => q.id === 'T2')?.workflow, 'computation');
      assert.equal(r.localBlocker(config, grant), 'workflow');
      assert.throws(() => r.startLocal(config, grant));
      assert.deepEqual(calls, {opens: 0, reads: 0});
      assert.equal(r.preview(config).tasks.find(q => q.id === 'T5')?.tool, 'verify');
    }
    assert.equal(chats.length + decisions.length + searches.length, 0);
  });

  test('適合の確認を繰り返しても許可を消費せず、開始時に再検査します ' + strategy, async t => {
    const r = new Runtime({dir: ':memory:', recover: false});
    t.after(() => r.close());
    const {grant, calls} = probe(simple);
    const config = {mission: simple, strategy, fault: false, allowJoins: strategy !== 'single'};
    assert.equal(r.localBlocker(config, grant), undefined);
    assert.equal(r.localBlocker(config, grant), undefined);
    assert.deepEqual(calls, {opens: 0, reads: 0});
    r.liveTrace = true;
    assert.equal(r.localBlocker(config, grant), 'environment');
    assert.throws(() => r.startLocal(config, grant));
    r.liveTrace = false;
    const other = {...config, mission: '異なる対象の情報を確認してください。'};
    assert.equal(r.localBlocker(other, grant), 'grant');
    assert.throws(() => r.startLocal(other, grant));
    const id = r.startLocal(config, grant);
    assert.equal(r.localBlocker(config, grant), 'grant');
    assert.throws(() => r.startLocal(config, grant));
    const state = await r.wait(id);
    assert.equal(state.localOperations?.receipt?.outcome, 'observed');
    assert.deepEqual(calls, {opens: 1, reads: 1});
  });
}

test('実行担当の機能設定と入力の制限を事前に照合し、設定を変更しません', async t => {
  const {provider, chats, decisions, searches} = await fakeProvider();
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const {grant, calls} = probe(simple);
  const config = request(simple);
  assert.equal(r.localBlocker(config, grant), undefined);
  const disabled = {...config, agentTools: false};
  assert.equal(r.localBlocker(disabled, grant), 'tools');
  assert.throws(() => r.startLocal(disabled, grant));
  const attached = {...config, attachments: [{name: 'article.txt', data: Buffer.from('青').toString('base64')}]};
  assert.equal(r.localBlocker(attached, grant), 'inputs');
  assert.throws(() => r.startLocal(attached, grant));
  assert.equal(r.localBlocker(config, grant), undefined);
  assert.deepEqual(calls, {opens: 0, reads: 0});
  assert.equal(chats.length + decisions.length + searches.length, 0);
});
