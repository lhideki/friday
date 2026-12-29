import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import type {ModelReply, Provider} from '../../src/contracts/index.ts';
import {exportSnapshot} from '../../src/reporting/report-files.ts';
import {answerWithLanguage} from '../../src/reporting/report-questions.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {decisionResponse, fakeProvider} from '../fixtures/research-fixture.ts';

const mission = '一般的なタスク管理ツールを作成してください。追加の査読は不要です。';
const options = {mission, budget: 1000000, iterations: 1, languageRoles: true};

function setup(t: TestContext, provider: Provider) {
  const r = new Runtime({dir: ':memory:', provider, runner: async () => [{ok: true, name: '確認'}]});
  t.after(() => r.close());
  return r;
}

function onAbort<T>(signal: AbortSignal | null | undefined, result: T) {
  assert.ok(signal && !signal.aborted);
  return new Promise<T>(resolve => signal.addEventListener('abort', () => resolve(result), {once: true}));
}

test('中止と同時に確定した判定は1回だけ精算し、生成も配分変更も行いません', async t => {
  for (const router of [false, true]) {
    const sent = Promise.withResolvers<void>();
    const {provider, chats, decisions} = await fakeProvider(undefined, {}, (_, init) => {
      const response = decisionResponse('attention');
      if (router) Object.assign(response.answers[0], {name: 'routing', choice: 'economy'});
      sent.resolve();
      return onAbort(init.signal, response);
    });
    const r = setup(t, provider);
    const id = r.start(router ? options : {mission});
    await sent.promise;
    r.control(id, 'cancel');
    const state = await r.wait(id);
    const {events} = r.read(id);
    const call = expectValue(events.find(e => e.type === 'model_call'));
    const cancel = expectValue(events.find(e => e.type === 'cancel'));
    assert.equal(call.task, router ? 'ROUTER' : 'T1');
    assert.equal(cancel.reserved, call.cap);
    assert.equal(state.status, 'cancelled');
    assert.equal(decisions.length, 1);
    assert.equal(chats.length, 0);
    assert.equal(state.cost, 10);
    assert.equal(state.reserved, 0);
    assert.deepEqual(state.byApi?.decisions, {count: 1, input: 100, output: 0, cost: 10});
    assert.equal(state.spending[expectValue(call.instance)], 10);
    assert.deepEqual(
      events.slice(cancel.seq).map(e => e.type),
      ['usage']
    );
    const usage = expectValue(events.at(-1));
    assert.equal(usage.status, 'cancelled');
    assert.equal(usage.assessment, undefined);
    assert.deepEqual([usage.task, usage.cap, usage.cached, usage.write], [call.task, call.cap, 10, 20]);
    assert.equal(state.report?.observer.spent, 10);
    assert.equal(state.report?.observer.reserved, 0);
    assert.ok(!state.report?.doubts.some(d => d.includes('未精算')));
    assert.equal(r.report(id, cancel.seq)?.observer.reserved, call.cap);
  }
});

test('Router の送信前に中止した場合は呼び出しも予約残もありません', async t => {
  const {provider, decisions, chats} = await fakeProvider();
  const r = setup(t, provider);
  const id = r.start(options);
  r.control(id, 'cancel');
  const state = await r.wait(id);
  assert.equal(state.status, 'cancelled');
  assert.deepEqual([decisions.length, chats.length, state.cost, state.reserved], [0, 0, 0, 0]);
  assert.ok(!r.read(id).events.some(e => e.type === 'model_call'));
});

test('Chat の終了通知後に届いた最終使用量は、終端記号を待つ間に中止しても一度だけ精算します', async t => {
  for (const phase of ['final', 'close', 'unfinished', 'missing', 'invalid', 'disconnect']) {
    const read = Promise.withResolvers<void>();
    let calls = 0;
    const {provider} = await fakeProvider(undefined, {}, undefined, (url, init) => {
      assert.ok(url.endsWith('/chat/completions'));
      calls++;
      const signal = expectValue(init.signal);
      const frames = [
        {choices: [{delta: {content: 'private reply'}}]},
        ...(phase === 'unfinished' ? [] : [{choices: [{delta: {}, finish_reason: 'stop'}]}]),
        ...(phase === 'missing'
          ? []
          : [{choices: [], usage: {prompt_tokens: phase === 'invalid' ? -1 : 120, completion_tokens: 45}}])
      ];
      const bytes = new TextEncoder().encode(frames.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''));
      const body = new ReadableStream(
        {
          start(controller) {
            controller.enqueue(bytes);
          },
          // Zero prefetch means the parser has read all frames before cancellation.
          pull(controller) {
            if (phase === 'disconnect') controller.close();
            else
              signal.addEventListener(
                'abort',
                () => (phase === 'close' ? controller.close() : controller.error(signal.reason)),
                {
                  once: true
                }
              );
            read.resolve();
          }
        },
        {highWaterMark: 0}
      );
      return new Response(body, {headers: {'content-type': 'text/event-stream'}});
    });
    const r = setup(t, provider);
    r.liveTrace = true;
    const id = r.start({mission, iterations: 1, agentTools: false});
    await read.promise;
    if (phase !== 'disconnect') r.control(id, 'cancel');
    const state = await r.wait(id);
    const {events} = r.read(id);
    const known = phase === 'final' || phase === 'close';
    const call = expectValue(events.find(e => e.type === 'model_call' && e.api === 'chat'));
    const usage = events.filter(e => e.type === 'usage' && e.api === 'chat');
    assert.equal(state.status, phase === 'disconnect' ? 'failed' : 'cancelled');
    assert.equal(calls, 1);
    assert.equal(state.reserved, known ? 0 : call.cap);
    assert.deepEqual(
      usage.map(e => [e.input, e.output]),
      known ? [[120, 45]] : []
    );
    assert.deepEqual(state.done, []);
    assert.doesNotMatch(JSON.stringify(events), /private reply/);
  }
});

test('シェルの初回精算と追送の確定・未確定を区別し、中止後はツールを起動しません', async t => {
  for (const step of ['initial', 'follow', 'unknown', 'rejected']) {
    const {provider} = await fakeProvider();
    const complete = provider.complete.bind(provider);
    const sent = Promise.withResolvers<void>();
    const r = setup(t, provider);
    const turns: boolean[] = [];
    provider.complete = async request => {
      if (request.task !== 'T2') return complete(request);
      const signal = expectValue(request.signal);
      turns.push(!!request.shell);
      if (request.shell) {
        const shellCall = {
          id: 'job_one',
          arguments: JSON.stringify({command: "jq 'add' /work/input.json", input: '[4,5]', toolId: ''})
        };
        const first = {input: 21, output: 18, shellCall};
        if (step !== 'initial') return first;
        sent.resolve();
        return onAbort(signal, first);
      }
      sent.resolve();
      const result = await onAbort(signal, {input: 90, output: step === 'unknown' ? NaN : 10, text: 'private reply'});
      if (step === 'rejected') throw signal.reason;
      return result;
    };
    const id = r.start({...options, strategy: 'single'});
    await sent.promise;
    r.control(id, 'cancel');
    const state = await r.wait(id);
    const {events} = r.read(id);
    const generating = events.filter(e => e.task === 'T2' && e.purpose === 'generation');
    const calls = generating.filter(e => e.type === 'model_call');
    const usage = generating.filter(e => e.type === 'usage');
    const initial = step === 'initial';
    const known = step === 'follow';
    assert.equal(state.status, 'cancelled');
    assert.deepEqual(turns, initial ? [true] : [true, false]);
    assert.equal(events.filter(e => e.type === 'shell_result').length, Number(!initial));
    assert.deepEqual(
      usage.map(e => e.input),
      known ? [21, 90] : [21]
    );
    assert.deepEqual(
      usage.map(e => e.cap),
      calls.slice(0, usage.length).map(e => e.cap)
    );
    assert.equal(state.reserved, initial || known ? 0 : calls[1].cap);
    assert.ok(events.every(e => e.reserved >= 0));
    assert.ok(events.slice(expectValue(events.find(e => e.type === 'cancel')).seq).every(e => e.type === 'usage'));
    assert.doesNotMatch(JSON.stringify(events), /private reply|jq 'add'/);
  }
});

test('並列調査の中止では確定した検索だけを計上し、使用量不明の予約を残します', async t => {
  const {provider} = await fakeProvider();
  const r = setup(t, provider);
  const sent = Promise.withResolvers<void>();
  let calls = 0;
  provider.complete = async ({signal, task}) => {
    if (++calls === 2) sent.resolve();
    return onAbort<ModelReply>(signal, {input: 90, output: 10, searchCalls: task === 'R1' ? 1 : undefined});
  };
  const id = r.start({
    mission: 'Researcher 2名で Web 検索して公式資料を調査してください。',
    strategy: 'hierarchical',
    budget: 1000000,
    iterations: 1
  });
  await sent.promise;
  r.control(id, 'cancel');
  const state = await r.wait(id);
  const {events} = r.read(id);
  const pending = expectValue(events.find(e => e.type === 'model_call' && e.api === 'responses' && e.task === 'R2'));
  assert.equal(state.status, 'cancelled');
  assert.equal(calls, 2);
  assert.equal(state.reserved, pending.cap);
  assert.deepEqual(
    events.filter(e => e.type === 'usage' && e.api === 'responses').map(e => e.task),
    ['R1']
  );
  assert.equal(state.report?.research?.calls, 1);
  assert.equal(state.report?.research?.pending, 1);
  assert.ok(state.report?.doubts.some(d => d.includes('未精算')));
  const rows = expectValue(exportSnapshot(r.db, id)?.activity).rows;
  assert.equal(rows.length, 2);
  assert.match(expectValue(rows.find(w => w.name.endsWith('1/2'))).summary, /中断.*精算済み/);
  assert.match(expectValue(rows.find(w => w.name.endsWith('2/2'))).summary, /未精算/);
  assert.doesNotMatch(JSON.stringify(rows), /最終版|出典を/);
  assert.deepEqual(state.done, []);
});

test('Reporter の応答が中止と重なっても、使用量だけを記録します', async t => {
  const {provider} = await fakeProvider();
  const r = setup(t, provider);
  const sent = Promise.withResolvers<void>();
  const complete = provider.complete.bind(provider);
  provider.complete = async request => {
    if (request.task !== 'REPORTER') return complete(request);
    sent.resolve();
    return onAbort(request.signal, {input: 90, output: 10, text: '{"note":"private reply","document":""}'});
  };
  const id = r.start(options);
  await sent.promise;
  r.control(id, 'cancel');
  const state = await r.wait(id);
  const {events} = r.read(id);
  const cancel = expectValue(events.find(e => e.type === 'cancel'));
  assert.equal(state.status, 'cancelled');
  assert.equal(state.reserved, 0);
  assert.deepEqual(
    events.slice(cancel.seq).map(e => [e.type, e.task, e.input]),
    [['usage', 'REPORTER', 90]]
  );
  assert.equal(state.officerNotes?.Reporter, undefined);
  assert.doesNotMatch(JSON.stringify(events), /private reply/);
  const at = (seq?: number) =>
    expectValue(exportSnapshot(r.db, id, seq)?.activity?.rows.find(w => w.name.startsWith('Reporter')));
  assert.match(at(cancel.seq).summary, /未精算/);
  assert.match(at().summary, /中断.*精算済み/);
  assert.doesNotMatch(at().summary, /private reply|執筆|採用/);
});

test('一時停止中の質問も中止し、判定後の回答生成を送らず質問台帳だけで精算します', async t => {
  for (const step of ['unsent', 'decision', 'unknown']) {
    const {provider, chats} = await fakeProvider();
    const r = setup(t, provider);
    const id = r.start({mission, budget: 1000000, iterations: 1});
    r.control(id, 'pause');
    const paused = await r.wait(id);
    assert.equal(paused.status, 'paused');
    const sent = Promise.withResolvers<void>();
    provider.decide = async ({signal}) => {
      sent.resolve();
      return onAbort(signal, {input: 100, output: step === 'unknown' ? NaN : 0});
    };
    const response = answerWithLanguage(r, id, {
      question: '進捗を教えてください。',
      at: paused.seq,
      target: 'Reporter'
    });
    if (step !== 'unsent') await sent.promise;
    r.control(id, 'cancel');
    const state = await r.wait(id);
    const answer = await response;
    assert.equal(state.status, 'cancelled');
    assert.equal(state.cost, paused.cost);
    assert.equal(answer.method, 'record');
    assert.ok(!chats.some(c => c.task === 'QUESTION'));
    const bill = expectValue(answer.inference);
    assert.deepEqual(state.questionUsage, answer.account);
    assert.ok(expectValue(r.read(id).events.at(-1)?.questionHeld) > 0);
    assert.deepEqual(
      bill.usage.map(u => u.api),
      step === 'decision' ? ['decisions'] : []
    );
    assert.equal((bill.reserved ?? 0) > 0, step === 'unknown');
    assert.equal(r.list()[0].cost, paused.cost + expectValue(bill.cost));
    assert.equal(answer.account?.held, bill.reserved);
    assert.equal(r.settling(id), false);
  }
});
