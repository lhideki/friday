import assert from 'node:assert/strict';
import test from 'node:test';
import {ModelHttpError, httpFailure} from '../../src/models/http-error.ts';
import {loadProvider} from '../../src/models/provider.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {markdown} from '../../src/reporting/report-export.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {decisionResponse, requestBody, type DecisionRequest} from '../fixtures/research-fixture.ts';

const model = 'gpt-5.4-mini';
const mission = '一般的なタスク管理ツールを作成してください。';
const secret = 'private-text-must-not-be-retained';

test('関数と推論量の競合は本文やキーを残さずに理由を表示します', async () => {
  const failure = await httpFailure(
    Response.json(
      {
        error: {
          message:
            'Function tools with reasoning_effort are not supported for gpt-5.4-mini in /v1/chat/completions. ' +
            secret,
          param: 'reasoning_effort',
          type: 'invalid_request_error',
          code: null
        }
      },
      {status: 400}
    ),
    'chat',
    model
  );
  assert.equal(failure.code, 'invalid_request_error');
  assert.equal(failure.parameter, 'reasoning_effort');
  assert.match(failure.message, /Chat Completions.*HTTP 400.*関数ツールと推論量/);
  assert.ok(!(failure.message + JSON.stringify(failure)).includes(secret));
});

test('Manager の HTTP 400 では確定済みの判定料金を保持し、未送信の追加生成だけを解放して再送しません', async t => {
  const model = 'gpt-6.2-sol';
  const sent: string[] = [];
  const provider = await loadProvider(
    () => secret,
    async (url, init) => {
      if (url.endsWith('/models')) return Response.json({data: [{id: model}, {id: 'gpt-6-luna'}]});
      if (url.endsWith('/decisions')) {
        const question = requestBody<DecisionRequest>(init).questions[0].name;
        sent.push(question);
        const reply = decisionResponse('standard', 0.44);
        reply.answers[0].name = question;
        return Response.json(reply);
      }
      assert.ok(url.endsWith('/responses'));
      sent.push('responses');
      return Response.json(
        {
          error: {
            message: 'Invalid schema for text.format ' + secret,
            param: 'text.format.schema.' + secret,
            type: 'invalid_request_error',
            code: 'invalid_json_schema'
          }
        },
        {status: 400}
      );
    }
  );
  const runtime = new Runtime({dir: ':memory:', provider});
  t.after(() => runtime.close());
  const s = await runtime.wait(runtime.start({mission, budget: 1_000_000, languageRoles: true}));
  const {events} = runtime.read(s.id);
  assert.deepEqual(sent, ['routing', 'focus', 'responses']);
  assert.equal(s.status, 'failed');
  const e = expectValue(events.at(-1));
  assert.equal(e.type, 'error');
  assert.equal(e.httpStatus, 400);
  assert.equal(e.errorCode, 'invalid_json_schema');
  assert.equal(e.parameter, 'text.format');
  assert.equal(e.task, 'T1');
  assert.equal(e.agent, 'lead');
  assert.equal(e.model, model);
  assert.equal(e.api, 'responses');
  assert.match(e.text, /Manager.*T1.*Responses API.*gpt-6\.2-sol.*HTTP 400.*text\.format/);
  const usage = events.filter(e => e.type === 'usage');
  assert.equal(usage.length, 2);
  assert.equal(
    s.cost,
    usage.reduce((total, row) => total + expectValue(row.cost), 0)
  );
  assert.equal(s.reserved, events.find(e => e.type === 'model_call' && e.api === 'responses')?.cap);
  assert.ok(s.reserved > 0 && s.reserved < expectValue(events.find(e => e.type === 'start')?.cap));
  assert.ok(events.every(e => e.reserved >= 0 && e.total + e.reserved <= s.plan.config.budget));
  const report = expectValue(s.report);
  assert.equal(report.research.pending, 0);
  assert.equal(report.research.calls, 0);
  assert.match(report.summary, /HTTP 400.*スキーマ/);
  assert.match(markdown(report), /HTTP 400/);
  assert.ok(!JSON.stringify([s, events, report]).includes(secret));
});

test('API エラーの本文や任意の識別子を保存せず、空の本文や HTML でも HTTP 番号を保持します', async () => {
  for (const body of [
    '',
    '<html>' + secret + '</html>',
    JSON.stringify({error: {param: secret, code: secret, type: secret, message: secret}})
  ]) {
    const failure = await httpFailure(new Response(body, {status: 400}), 'chat', model);
    assert.ok(failure instanceof ModelHttpError);
    assert.equal(failure.status, 400);
    assert.match(failure.message, /HTTP 400/);
    assert.ok(!(failure.message + JSON.stringify(failure)).includes(secret));
  }
  const failure = await httpFailure(
    Response.json({error: {param: 'tools[0].function.parameters', code: 'invalid_function_parameters'}}, {status: 400}),
    'chat',
    model
  );
  assert.equal(failure.parameter, 'tools');
  assert.match(failure.message, /ツールの引数/);
});
