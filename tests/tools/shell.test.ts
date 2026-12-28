import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import {AgentFleet} from '../../src/models/ai-agents.ts';
import {loadProvider} from '../../src/models/provider.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {ShellSession, shellReply} from '../../src/tools/shell/sdk.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider, requestBody} from '../fixtures/research-fixture.ts';

const mission = '来場者数を記録するカウンターアプリを作成してください。追加の査読は不要です。';
const options = {mission, budget: 1000000, iterations: 1, languageRoles: true};
const call = (command: string, input = '[4,5]', toolId = '') => ({
  id: 'job_one',
  arguments: JSON.stringify({command, input, toolId})
});
const script = "jq 'add' /work/input.json";
async function prepare(t: TestContext) {
  const f = await fakeProvider();
  const r = new Runtime({dir: ':memory:', provider: f.provider, runner: async () => [{ok: true, name: '記録'}]});
  t.after(() => r.close());
  return {...f, r, complete: f.provider.complete.bind(f.provider)};
}

test('Responses API の関数を SDK の shell_call に変換し、出力を1回だけ同じ担当に戻します', async () => {
  let sent = 0,
    settled = 0,
    ran = 0;
  const model = 'gpt-5.4-mini';
  const provider = await loadProvider(
    () => 'mock',
    async (url, init) => {
      if (url.endsWith('/models')) return Response.json({data: [{id: model}]});
      assert.equal(url, 'https://api.openai.com/v1/responses');
      const body = requestBody<{
        input: string;
        tools?: {name: string; strict: boolean}[];
        parallel_tool_calls?: boolean;
      }>(init);
      sent++;
      if (sent === 1) {
        assert.equal(body.tools?.length, 1);
        assert.equal(body.tools?.[0].name, 'shell');
        assert.equal(body.tools?.[0].strict, true);
        assert.equal(body.parallel_tool_calls, false);
        const {id, arguments: args} = call(script);
        return Response.json({
          status: 'completed',
          output: [{call_id: id, type: 'function_call', name: 'shell', arguments: args}],
          usage: {input_tokens: 90, output_tokens: 30}
        });
      }
      assert.equal(settled, 1);
      assert.equal(body.tools, undefined);
      assert.match(body.input, /"result":9/);
      return Response.json({
        status: 'completed',
        output: [{type: 'message', content: [{type: 'output_text', text: 'done'}]}],
        usage: {input_tokens: 120, output_tokens: 4}
      });
    }
  );
  const session = new ShellSession({
    settle(result) {
      settled++;
      assert.equal(result.input, 90);
    },
    async execute(invocation) {
      ran++;
      assert.deepEqual(invocation.input, [4, 5]);
      return 9;
    },
    send() {
      assert.equal(ran, 1);
    }
  });
  const result = await new AgentFleet().invoke(
    provider,
    'r1',
    'Worker',
    'unit',
    {model, api: 'responses', task: 'T1', prompt: '合計を確認してください。'},
    session
  );
  assert.equal(result.text, 'done');
  assert.equal(result.input, 120);
  assert.equal(sent, 2);
  assert.equal(ran, 1);
  const good = {call_id: 'one', type: 'function_call', name: 'shell', arguments: '{}'};
  assert.equal(shellReply([good, good]), undefined);
  assert.equal(shellReply([{...good, name: 'shell2'}]), undefined);
  await assert.rejects(session.tool.shell.run({commands: [script]}), /予約/);
});

test('Single でも単発の処理は可能です。別個体の参加、コマンドや出力の永続化は行いません', async t => {
  const {r, provider, complete} = await prepare(t);
  const turns: string[] = [];
  provider.complete = async request => {
    if (request.task === 'T2') {
      turns.push(expectValue(request.instance));
      if (request.shell) return {shellCall: call(script, '[14501,14701]'), input: 21, output: 18};
      assert.match(request.prompt ?? '', /"result":29202/);
    }
    return complete(request);
  };
  const s = await r.wait(r.start({...options, strategy: 'single'}));
  assert.equal(s.status, 'completed');
  assert.equal(s.reserved, 0);
  assert.deepEqual(turns, ['solo', 'solo']);
  assert.ok(!s.plan.tasks.some(t => t.join));
  const {events} = r.read(s.id);
  assert.equal(events.filter(e => e.type === 'shell_result').length, 1);
  for (const start of events.filter(e => e.type === 'start')) {
    const audit = expectValue(events.findLast(e => e.type === 'observer_audit' && e.seq < start.seq));
    const estimate = expectValue(events.find(e => e.event_id === audit.estimateId)?.estimate);
    const row = expectValue(estimate.work.find(w => w.task === start.task));
    assert.deepEqual(start.calls, row.calls);
    assert.equal(
      start.cap,
      row.calls.reduce((sum, c) => sum + c.ceiling, 0)
    );
    assert.equal(start.cap, audit.audit?.work.find(w => w.task === start.task)?.ceiling);
    if (start.task === 'T2') {
      const generation = expectValue(row.calls.find(c => c.purpose === 'generation'));
      const extra = expectValue(generation.shellAllowance);
      assert.ok(extra.schema > 0 && extra.follow > 0);
      const actual = events.filter(e => e.type === 'model_call' && e.task === start.task && e.batch === start.batch);
      assert.equal(
        actual.reduce((sum, e) => sum + expectValue(e.cap), 0),
        start.cap
      );
    }
  }
  assert.ok(!JSON.stringify(events).includes(script));
  assert.ok(!JSON.stringify(events).includes('[14501,14701]'));
  assert.equal(r.db.prepare('SELECT count(*) AS n FROM tool_versions').get()?.n, 0);
  assert.ok(events.every(e => e.reserved >= 0 && e.total + e.reserved <= s.plan.config.budget));
});

test('旧形式のシェル応答も直近20件の合否に加えず、追送の使用量不明時は初回費用だけを集計します', async t => {
  const {r, provider} = await prepare(t);
  const {catalog} = provider;
  const s = {id: 'synthetic', plan: {catalog}, iteration: 1};
  const task = {id: 'T2', model: catalog.models[0].id, agent: 'writer', cap: 'cap.draft', api: 'responses'};
  const partial = {input: 20, output: 10, cached: 3, write: 1, cost: 2, toolCost: 0, latencyMs: 4};
  const final = {input: 120, output: 45, cached: 5, write: 2, cost: 5, toolCost: 0, latencyMs: 10};
  for (let batch = 1; batch <= 22; batch++) {
    // Older versions stored 1 even when the final call was cancelled.
    r.observations.add(s, {...task, id: 'T2/shell'}, batch, 4, 1, partial);
    if (batch === 22) break;
    r.observations.add(s, task, batch, 10, Number(batch === 1), batch === 21 ? undefined : final);
  }
  const [row] = r.observations.history(catalog);
  assert.deepEqual([row.count, row.passed, row.metered, row.avgMs], [20, 0, 19, 14]);
  assert.deepEqual([row.input, row.output, row.cached, row.write], [140, 55, 8, 3]);
  assert.equal(row.cost, 20 * partial.cost + 19 * final.cost);
});

test('未配布の ID とホスト上のファイルは読まず、エラー詳細はモデルに返しません', async t => {
  const {r, provider, complete} = await prepare(t);
  const failures: string[] = [];
  provider.complete = async request => {
    if (['T2', 'T3'].includes(request.task ?? '')) {
      if (request.shell)
        return {
          shellCall: request.task === 'T2' ? call('', '{}', 'a'.repeat(64)) : call('cat /work/does-not-exist.json'),
          input: 20,
          output: 10
        };
      failures.push(expectValue(request.prompt));
    }
    return complete(request);
  };
  const s = await r.wait(r.start(options));
  assert.equal(s.status, 'completed');
  assert.equal(s.reserved, 0);
  assert.equal(failures.length, 2);
  for (const prompt of failures) {
    assert.match(prompt, /結果を確認できません/);
    assert.doesNotMatch(prompt, /does-not-exist|[a]{64}/);
  }
  assert.equal(r.read(s.id).events.filter(e => e.type === 'shell_error').length, 2);
});

test('動的ツール無効時や見積もりに余裕がない場合は追加の呼び出しを提示しません', async t => {
  for (const disabled of [true, false]) {
    const {r, provider, complete} = await prepare(t);
    const config = {...options, dynamicTools: !disabled};
    const budget = disabled ? config.budget : expectValue(r.preview(config).budgetEstimate).initial;
    let first = false;
    provider.complete = async request => {
      if (request.task === 'T1') {
        first = true;
        assert.equal(request.shell, false);
        if (disabled) assert.doesNotMatch(JSON.stringify(request.format), /toolRequest/);
      }
      return complete(request);
    };
    const s = await r.wait(r.start({...config, budget}));
    assert.ok(first);
    assert.equal(s.status, 'completed');
    assert.equal(s.reserved, 0);
    assert.ok(r.read(s.id).events.every(e => e.reserved >= 0 && e.total + e.reserved <= budget));
  }
});
