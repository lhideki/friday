import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import {writingToolEvidence} from '../../src/agents/tool-evidence.ts';
import {requestsFor} from '../../src/models/request.ts';
import {envelope} from '../../src/workflows/workflow-schema.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const mission = 'What is the total length of the two rails?';
const sections = [{heading: 'Data', body: 'The measurements are missing.'}];
const title = 'Rails';
const summary = 'Check the measurements.';
const replies = {
  T1: {title, summary, points: ['Use the same unit.'], criteria: ['Give the combined length.']},
  T2: {sections},
  T3: {points: ['The inputs are missing.']},
  T4: {title, summary, sections, lead: 'discussion'}
};
const command = "jq 'add' /work/input.json";
const input = '[29875,15321]';

async function run(t: TestContext, strategy: string, mode: 'disabled' | 'unused' | 'success' | 'failure' | 'invalid') {
  const {provider, chats} = await fakeProvider(undefined, replies);
  const complete = provider.complete.bind(provider);
  const seen: string[] = [];
  provider.complete = async request => {
    if (request.shell) {
      seen.push(expectValue(request.task));
      if (request.task === 'T3' && mode !== 'unused')
        return {
          shellCall: {
            id: 'try_one',
            arguments:
              mode === 'invalid'
                ? '{}'
                : JSON.stringify({
                    command: mode === 'failure' ? 'cat /work/absent.json' : command,
                    input,
                    toolId: ''
                  })
          },
          input: 28,
          output: 13
        };
    } else if (request.task === 'T3' && mode !== 'disabled') {
      assert.match(request.prompt ?? '', mode === 'success' ? /"result":45196/ : /出力を根拠にしない/);
    }
    return complete(request);
  };
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const state = await r.wait(
    r.start({mission, strategy, languageRoles: true, agentTools: mode !== 'disabled', budget: 1_500_000, iterations: 1})
  );
  assert.equal(state.status, 'completed');
  assert.equal(state.reserved, 0);
  assert.equal(seen.includes('T2'), mode !== 'disabled');
  assert.equal(seen.includes('T3'), mode !== 'disabled');
  const events = r.read(state.id).events;
  assert.equal(events.filter(e => e.type === 'shell_result').length, Number(mode === 'success'));
  assert.equal(events.filter(e => e.type === 'shell_error').length, Number(mode === 'failure'));
  const prompt = (role: string) => expectValue(chats.find(c => c.task === role)).prompt;
  return {state, events, prompt, chats};
}

test('発行なし、未使用、計算成功、実行失敗、入力不正を両編成で区別し、コマンドと結果を転送しません', async t => {
  for (const strategy of ['single', 'hierarchical']) {
    for (const mode of ['success', 'failure', 'invalid', 'unused', 'disabled'] as const) {
      const {events, prompt, chats} = await run(t, strategy, mode);
      const draft = mode === 'disabled' ? 'notOffered' : 'unused';
      const findings = mode === 'disabled' || mode === 'unused' ? draft : mode === 'success' ? 'returned' : 'failed';
      for (const role of ['T4', 'VERIFIER', 'OBSERVER']) {
        const text = prompt(role);
        assert.ok(text.includes('"shellActivity":'), role);
        assert.ok(text.includes('"draft":"' + draft + '"'), role);
        assert.ok(text.includes('"findings":"' + findings + '"'), role);
        assert.match(text, /正しさ.*保証しません/);
        for (const value of [command, input, '"result":45196', 'absent.json']) assert.ok(!text.includes(value));
      }
      assert.ok(
        chats
          .filter(c => !['T4', 'VERIFIER', 'OBSERVER'].includes(c.task))
          .every(c => !c.prompt.includes('"shellActivity":'))
      );
      for (const value of [command, input, '"result":45196', 'absent.json'])
        assert.ok(!JSON.stringify(events).includes(value));
    }
  }
});

test('前の版の成果、未完了の作業、利用記録のない旧形式は「未使用」とも「成功」とも扱いません', async t => {
  const {state} = await run(t, 'single', 'success');
  assert.equal(writingToolEvidence(state)?.findings, 'returned');
  const changed = {...state, results: {...state.results, T3: 'another-result'}};
  assert.equal(writingToolEvidence(changed)?.draft, 'unused');
  assert.equal(writingToolEvidence(changed)?.findings, undefined);
  assert.equal(writingToolEvidence({...changed, done: state.done.filter(id => id !== 'T2')}), undefined);
  assert.equal(writingToolEvidence({...state, writingTools: undefined}), undefined);
});

test('引き継ぎ上限では原稿と所見を優先し、記録を除いても長すぎるときは停止します', async t => {
  const {state} = await run(t, 'single', 'unused');
  const task = expectValue(state.plan.tasks.find(x => x.id === 'T4'));
  const shellActivity = expectValue(writingToolEvidence(state));
  const {contextBytes} = envelope(task);
  const request = (length: number) =>
    expectValue(
      requestsFor(task, state.plan, {}, [], [], undefined, undefined, undefined, {
        draft: [{heading: 'Header', body: 'z'.repeat(length)}],
        findings: ['Finding'],
        shellActivity
      }).generation
    );
  const small = request(16);
  const large = request(contextBytes - 200);
  assert.match(small.prompt ?? '', /"shellActivity":/);
  assert.doesNotMatch(large.prompt ?? '', /"shellActivity":/);
  assert.ok(large.prompt?.includes('z'.repeat(contextBytes - 200)));
  assert.match(large.prompt ?? '', /Finding/);
  assert.equal(small.ceiling, large.ceiling);
  assert.throws(() => request(contextBytes), /中間成果/);
});
