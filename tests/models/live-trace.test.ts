import assert from 'node:assert/strict';
import test from 'node:test';
import {chatBody, responseBody} from '../../src/models/stream.ts';
import {loadProvider} from '../../src/models/provider.ts';
import {LiveTraceBuffer} from '../../src/runtime/live-trace.ts';

export const wire = (event: object | '[DONE]') =>
  'data: ' + (event === '[DONE]' ? event : JSON.stringify(event)) + '\r\n\r\n';
const bytes = new TextEncoder();
const response = (...events: (object | '[DONE]')[]) => {
  const data = bytes.encode(events.map(wire).join(''));
  return new Response(
    new ReadableStream({
      start(controller) {
        for (let i = 0; i < data.length; i += 7) controller.enqueue(data.slice(i, i + 7));
        controller.close();
      }
    }),
    {headers: {'content-type': 'text/event-stream'}}
  );
};
test('Chat は分割 UTF-8 と確定利用量を復元し、途中出力だけを通知します', async () => {
  const seen: object[] = [];
  const body = await chatBody(
    response(
      {choices: [{delta: {content: '日本語'}}]},
      {choices: [{delta: {content: 'です。', reasoning_content: '非公開'}}]},
      {choices: [{delta: {}, finish_reason: 'stop'}]},
      {choices: [], usage: {prompt_tokens: 10, completion_tokens: 8}},
      '[DONE]'
    ),
    (kind, text) => seen.push({kind, text})
  );
  assert.equal(body.choices[0].message.content, '日本語です。');
  assert.deepEqual(body.usage, {prompt_tokens: 10, completion_tokens: 8});
  assert.deepEqual(seen, [
    {kind: 'output', text: '日本語'},
    {kind: 'output', text: 'です。'}
  ]);
  await assert.rejects(
    chatBody(response({choices: [{delta: {content: '未確定'}}]}, '[DONE]'), () => {}),
    /確定応答/
  );
});
test('Responses は公開要約・出力・検索状態のみ通知し、確定応答の原形を維持します', async () => {
  const seen: object[] = [];
  const terminal = {
    status: 'completed',
    output: [{type: 'function_call', arguments: '秘密'}],
    usage: {input_tokens: 10, output_tokens: 5}
  };
  const body = await responseBody(
    response(
      {type: 'response.reasoning_summary_text.delta', delta: '確認中'},
      {type: 'response.function_call_arguments.delta', delta: '秘密'},
      {type: 'response.web_search_call.searching'},
      {type: 'response.output_text.delta', delta: '報告'},
      {type: 'response.completed', response: terminal}
    ),
    (kind, text) => seen.push({kind, text})
  );
  assert.deepEqual(body, terminal);
  assert.deepEqual(seen, [
    {kind: 'summary', text: '確認中'},
    {kind: 'tool', text: '検索中'},
    {kind: 'output', text: '報告'}
  ]);
  await assert.rejects(
    responseBody(response({type: 'response.output_text.delta', delta: '未確定'}), () => {}),
    /確定応答/
  );
});
test('実モデル用アダプタは予約された一回の生成で SSE を要求し、利用量を保持します', async () => {
  const calls: object[] = [];
  const provider = await loadProvider(
    () => 'dummy',
    async (url, init) => {
      if (url.endsWith('/models')) return Response.json({data: [{id: 'gpt-5.4-mini'}]});
      calls.push(JSON.parse(String(init.body)));
      return response(
        {choices: [{delta: {content: '結果'}}]},
        {choices: [{finish_reason: 'stop', delta: {}}]},
        {choices: [], usage: {prompt_tokens: 12, completion_tokens: 3}},
        '[DONE]'
      );
    }
  );
  const result = await provider.complete!({
    model: 'gpt-5.4-mini',
    prompt: '確認',
    task: 'A1',
    limit: 100,
    onTrace: () => {}
  });
  assert.equal(calls.length, 1);
  assert.equal((calls[0] as {stream: boolean}).stream, true);
  assert.equal(result.text, '結果');
  assert.equal(result.input, 12);
  assert.equal(result.output, 3);
});
test('LIVE TRACE は行単位で保持し、差分では更新された同じ行を返します', () => {
  const traces = new LiveTraceBuffer();
  traces.add('a', 3, 0, 'lead', 'T1', 'output', '主要');
  const first = traces.read('a', 0)[0];
  traces.add('a', 3, 1, 'worker', 'T2', 'summary', '検証');
  traces.add('a', 3, 2, 'lead', 'T1', 'output', 'な');
  traces.add('a', 3, 3, 'lead', 'T1', 'output', ' ');
  traces.add('a', 3, 4, 'lead', 'T1', 'output', '項目');
  const changes = traces.read('a', first.revision);
  assert.equal(changes.length, 2);
  assert.equal(changes[0].text, '検証');
  assert.equal(changes[1].id, first.id);
  assert.equal(changes[1].text, '主要な 項目');
  assert.equal(first.text, '主要');
  assert.deepEqual(traces.read('a', changes[1].revision), []);
  traces.add('a', 3, 5, 'worker', 'T2', 'summary', '中');
  traces.add('a', 3, 6, 'lead', 'T1', 'output', '\n');
  traces.add('a', 3, 7, 'lead', 'T1', 'output', '次');
  traces.add('a', 3, 8, 'lead', 'T1', 'tool', '検索中');
  traces.add('a', 3, 9, 'lead', 'T1', 'output', '結果');
  traces.add('a', 4, 10, 'lead', 'T1', 'output', '新しいイベント');
  const all = traces.read('a', 0);
  assert.deepEqual(
    all.map(row => row.text),
    ['主要な 項目', '検証中', '次', '検索中', '結果', '新しいイベント']
  );
  assert.equal(all[0].id, first.id);
});

test('LIVE TRACE の行長・件数・実行数を制限し、長いチャンクと Unicode を欠損させません', () => {
  const traces = new LiveTraceBuffer();
  const text = 'あ😀'.repeat(101);
  traces.add('a', 3, 0, 'worker', 'T1', 'output', text);
  const first = traces.read('a', 0);
  assert.equal(first.map(row => row.text).join(''), text);
  assert.ok(first.every(row => Array.from(row.text).length <= 80));
  for (let n = 0; n < 300; n++) traces.add('a', n + 4, n, 'worker', 'T1', 'output', '項目');
  const retained = traces.read('a', 0);
  assert.equal(retained.length, 240);
  assert.equal(retained.at(-1)!.anchor, 303);
  assert.deepEqual(traces.read('a', retained.at(-1)!.revision), []);
  for (const run of ['b', 'c', 'd', 'e']) traces.add(run, 1, 0, 'worker', 'T2', 'summary', run);
  assert.deepEqual(traces.read('a', 0), []);
  assert.equal(traces.read('b', 0)[0].text, 'b');
  traces.delete('b');
  assert.deepEqual(traces.read('b', 0), []);
});

test('Responses の推論要約はライブ観測の時だけ要求し、呼び出しを追加しません', async () => {
  const requests: Array<Record<string, unknown>> = [];
  const provider = await loadProvider(
    () => 'dummy',
    async (url, init) => {
      if (url.endsWith('/models')) return Response.json({data: [{id: 'gpt-5.4-mini'}]});
      requests.push(JSON.parse(String(init.body)));
      const completed = {
        status: 'completed',
        output: [{type: 'message', status: 'completed', content: [{type: 'output_text', text: '結果'}]}],
        usage: {input_tokens: 10, output_tokens: 5}
      };
      return requests.length === 1
        ? response(
            {type: 'response.reasoning_summary_text.delta', delta: '要約'},
            {type: 'response.completed', response: completed}
          )
        : Response.json(completed);
    }
  );
  const call = {model: 'gpt-5.4-mini', task: 'A1', prompt: '確認', limit: 100, effort: 'low', api: 'responses'};
  const trace: string[] = [];
  const live = await provider.complete!({...call, onTrace: (kind, text) => trace.push(kind + ':' + text)});
  const ordinary = await provider.complete!(call);
  assert.deepEqual(live, ordinary);
  assert.deepEqual(trace, ['summary:要約']);
  assert.deepEqual(requests[0].reasoning, {effort: 'low', summary: 'auto'});
  assert.deepEqual(requests[1].reasoning, {effort: 'low'});
  assert.equal(requests.length, 2);
});
