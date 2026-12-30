import assert from 'node:assert/strict';
import test from 'node:test';
import {openAIModels} from '../../src/models/catalog.ts';
import {loadProvider} from '../../src/models/provider.ts';
import {markdown} from '../../src/reporting/report-export.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider, requestBody, type ToolRequest} from '../fixtures/research-fixture.ts';

const model = 'gpt-5.4-mini';
const command = {
  type: 'function_call',
  status: 'completed',
  id: 'fc_example',
  call_id: 'call_example',
  name: 'shell',
  arguments: JSON.stringify({command: "jq 'add' /work/input.json", toolId: '', input: '[4,5]'})
};
const preamble = {
  type: 'message',
  phase: 'commentary',
  status: 'completed',
  content: [{type: 'output_text', text: '計算します。'}]
};
const usage = {
  input_tokens: 100,
  output_tokens: 30,
  input_tokens_details: {cached_tokens: 10},
  output_tokens_details: {reasoning_tokens: 12}
};

test('Manager は推論量と関数を Responses API で併用し、結果を同じ予算内で一度だけ確認します', async t => {
  const lead: ToolRequest[] = [];
  const {provider, searches} = await fakeProvider(undefined, {}, undefined, (url, init) => {
    if (url.endsWith('/chat/completions')) {
      assert.ok(!Object.hasOwn(requestBody<object>(init), 'tools'));
      return;
    }
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const body = requestBody<ToolRequest>(init);
    assert.equal(body.store, false);
    assert.equal(body.text.format.type, 'json_schema');
    assert.equal(body.text.format.strict, true);
    for (const key of [
      'messages',
      'reasoning_effort',
      'response_format',
      'max_completion_tokens',
      'previous_response_id'
    ])
      assert.ok(!Object.hasOwn(body, key));
    if (!body.text.format.name.endsWith('_T1')) return;
    lead.push(body);
    if (lead.length === 1)
      return Response.json({status: 'completed', output: [{type: 'reasoning'}, preamble, command], usage});
    return;
  });
  const runtime = new Runtime({dir: ':memory:', provider, runner: async () => [{ok: true, name: '検査'}]});
  t.after(() => runtime.close());
  const s = await runtime.wait(
    runtime.start({
      mission: '一般的なタスク管理ツールを作成してください。',
      budget: 1_000_000,
      languageRoles: true,
      iterations: 1
    })
  );
  const {events} = runtime.read(s.id);
  assert.equal(s.status, 'completed', events.at(-1)?.text);
  assert.equal(lead.length, 2);
  const [first, follow] = lead;
  assert.equal(first.model, 'gpt-6.2-sol');
  assert.deepEqual(first.reasoning, {effort: 'high'});
  assert.ok(first.text.format.schema.required.includes('toolRequest'));
  assert.ok(first.text.format.schema.required.includes('fleet'));
  assert.equal(first.max_output_tokens, 6000);
  assert.equal(first.tools?.length, 1);
  const tool = expectValue(first.tools?.[0]);
  assert.equal(tool.type, 'function');
  assert.equal(tool.name, 'shell');
  assert.equal(tool.strict, true);
  assert.equal(tool.parameters.additionalProperties, false);
  assert.deepEqual(tool.parameters.required, ['command', 'toolId', 'input']);
  assert.equal(first.parallel_tool_calls, false);
  assert.equal(follow.tools, undefined);
  assert.deepEqual(follow.reasoning, first.reasoning);
  assert.deepEqual(follow.text, first.text);
  assert.equal(follow.max_output_tokens, first.max_output_tokens);
  assert.match(follow.input, /"result":9/);
  assert.equal(events.filter(e => e.type === 'shell_result').length, 1);
  const metered = events.filter(e => e.type === 'usage' && e.task === 'T1' && e.purpose === 'generation');
  assert.deepEqual(
    metered.map(e => e.api),
    ['responses', 'responses']
  );
  assert.equal(metered[0].reasoningTokens, 12);
  assert.equal(metered[0].cost, Math.ceil(90 * 2 + 10 * 0.1 + 30 * 10));
  assert.equal(s.reserved, 0);
  assert.ok(events.every(e => e.total + e.reserved <= s.plan.config.budget && e.reserved >= 0));
  assert.equal(searches.length, 0);
  assert.equal(s.searchUsed, 0);
  const report = expectValue(s.report);
  assert.equal(report.research.pending, 0);
  assert.match(markdown(report), /生成 \| Responses API/);
  assert.doesNotMatch(JSON.stringify([s, events]), /\/work\/input\.json/);
});

test('OpenAI の全生成候補で関数と許可された推論量を併用し、シェル枠がないときは通常の生成を維持します', async () => {
  const sent: [string, string, string][] = [];
  const provider = await loadProvider(
    () => 'fake',
    async (url, init) => {
      if (url.endsWith('/models')) return Response.json({data: openAIModels.map(({id}) => ({id}))});
      const body = requestBody<ToolRequest & {reasoning_effort?: string}>(init);
      if (url.endsWith('/responses')) {
        assert.ok(!Object.hasOwn(body, 'reasoning_effort'));
        assert.equal(body.tools?.[0].type, 'function');
        sent.push([body.model, body.reasoning.effort, 'responses']);
        return Response.json({status: 'completed', output: [command], usage});
      }
      assert.ok(url.endsWith('/chat/completions'));
      assert.equal(body.tools, undefined);
      sent.push([body.model, expectValue(body.reasoning_effort), 'chat']);
      return Response.json({choices: [{message: {content: 'ok'}}], usage: {prompt_tokens: 20, completion_tokens: 1}});
    }
  );
  const complete = expectValue(provider.complete);
  const models = provider.catalog.models.filter(m => m.tools && !m.decisionOnly);
  assert.ok(models.some(m => m.id === model));
  for (const m of models)
    for (const effort of expectValue(m.efforts)) {
      const request = {model: m.id, task: 'A1', effort, prompt: '助言してください。', limit: 1200};
      const result = await complete({...request, shell: true});
      assert.equal(result.shellCall?.id, command.call_id);
      assert.equal((await complete(request)).text, 'ok');
      assert.deepEqual(sent.splice(0), [
        [m.id, effort, 'responses'],
        [m.id, effort, 'chat']
      ]);
    }
});

test('出力の途中終了、複数命令、想定外の関数や拒否では処理を行わず、利用量は維持します', async () => {
  const message = {type: 'message', content: [{type: 'output_text', text: 'data'}]};
  const responses = [
    {status: 'incomplete', output: [command]},
    {status: 'completed', output: [{...command, status: 'incomplete'}]},
    {status: 'completed', output: [{...command, name: 'other'}]},
    {status: 'completed', output: [{...command, call_id: ''}]},
    {status: 'completed', output: [command, command]},
    {status: 'completed', output: [command, message]},
    {status: 'completed', output: [preamble]},
    {status: 'completed', output: [{type: 'message', content: [{type: 'refusal'}]}]}
  ];
  const provider = await loadProvider(
    () => 'mock',
    async url => {
      if (url.endsWith('/models')) return Response.json({data: [{id: model}]});
      assert.ok(url.endsWith('/responses'));
      return Response.json({...responses.shift(), usage});
    }
  );
  const complete = expectValue(provider.complete);
  while (responses.length) {
    const reply = await complete({model, task: 'T1', prompt: '確認', shell: true, effort: 'none', limit: 200});
    assert.equal(reply.shellCall, undefined);
    assert.equal(reply.text, undefined);
    assert.equal(reply.input, 100);
    assert.equal(reply.output, 30);
  }
});

test('本文を破棄した確定応答のうち、明示されたテキスト出力上限だけを識別します', async () => {
  const partial = {type: 'message', status: 'incomplete', content: [{type: 'output_text', text: 'discarded'}]};
  const cut = {status: 'incomplete', output: [partial], incomplete_details: {reason: 'max_output_tokens'}};
  const cases = [
    {frame: cut, expected: true},
    {frame: {...cut, output: [{type: 'reasoning'}]}, expected: true},
    {frame: {...cut, output: []}, expected: true},
    {frame: {...cut, status: 'failed'}, expected: false},
    {frame: {...cut, incomplete_details: undefined}, expected: false},
    {frame: {...cut, incomplete_details: {reason: 'content_filter'}}, expected: false},
    {frame: {...cut, output: [command]}, expected: false},
    {frame: {...cut, output: [partial, {type: 'message', content: [{type: 'refusal'}]}]}, expected: false}
  ];
  for (const {frame, expected} of cases) {
    const provider = await loadProvider(
      () => 'mock',
      async url => (url.endsWith('/models') ? Response.json({data: [{id: model}]}) : Response.json({...frame, usage}))
    );
    const reply = await expectValue(provider.complete)({
      model,
      prompt: '確認',
      task: 'T1',
      api: 'responses',
      limit: 30
    });
    assert.equal(reply.incomplete, expected ? 'max_output_tokens' : undefined);
    assert.equal(reply.text, undefined);
    assert.equal(reply.shellCall, undefined);
    assert.doesNotMatch(JSON.stringify(reply), /discarded/);
    assert.equal(reply.output, 30);
    assert.equal(reply.input, 100);
  }
});
