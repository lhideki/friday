import type {ModelCall, Send} from '../contracts/index.ts';

// Only documented public output deltas and tool status are exposed. Never
// publish raw provider frames, arguments, encrypted reasoning or credentials.
type TransportResponse = Awaited<ReturnType<Send>>;
type Trace = NonNullable<ModelCall['onTrace']>;
export async function* sse(response: TransportResponse) {
  const reader = response.body?.getReader();
  if (!reader) throw Error('ストリームの本文がありません。');
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, {stream: true});
      let match: RegExpExecArray | null;
      while ((match = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const data = frame
          .split(/\r?\n/)
          .filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).trimStart())
          .join('\n');
        if (data) yield data === '[DONE]' ? null : JSON.parse(data);
      }
      if (buffer.length > 16 * 1024 * 1024) throw Error('ストリームの上限を超えました。');
    }
    if (buffer.trim()) throw Error('ストリームが中断されました。');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function streaming(response: TransportResponse, trace?: Trace) {
  return trace && response.headers?.get('content-type')?.includes('text/event-stream');
}

export async function responseBody(response: TransportResponse, trace?: Trace) {
  if (!streaming(response, trace)) return response.json();
  for await (const event of sse(response)) {
    if (!event) break;
    if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') trace?.('output', event.delta);
    else if (event.type === 'response.reasoning_summary_text.delta' && typeof event.delta === 'string')
      trace?.('summary', event.delta);
    else if (
      [
        'response.web_search_call.in_progress',
        'response.web_search_call.searching',
        'response.web_search_call.completed'
      ].includes(event.type)
    )
      trace?.(
        'tool',
        {
          'response.web_search_call.in_progress': 'Web 検索開始',
          'response.web_search_call.searching': '検索中',
          'response.web_search_call.completed': 'Web 検索完了'
        }[event.type as string]!
      );
    if (['response.completed', 'response.incomplete', 'response.failed'].includes(event.type) && event.response)
      return event.response;
    if (event.type === 'error') throw Error('モデルのストリームでエラーが発生しました。');
  }
  throw Error('モデルの確定応答を受信できませんでした。');
}

export async function chatBody(response: TransportResponse, trace?: Trace, signal?: AbortSignal) {
  if (!streaming(response, trace)) return response.json();
  let content = '',
    usage,
    finalUsage,
    finished = false,
    refused = false;
  try {
    for await (const event of sse(response)) {
      if (!event) {
        if (!finished || !usage) break;
        return {choices: [{message: {content: refused ? undefined : content}}], usage};
      }
      // Only the separate, empty-choices usage frame after finish_reason
      // can settle an abort while waiting for [DONE]. Never accept the text.
      finalUsage =
        finished && !event.error && Array.isArray(event.choices) && !event.choices.length ? event.usage : undefined;
      if (event.error) throw Error('モデルのストリームでエラーが発生しました。');
      const choice = event.choices?.[0];
      if (typeof choice?.delta?.content === 'string') {
        content += choice.delta.content;
        trace?.('output', choice.delta.content);
      }
      if (choice?.delta?.refusal || choice?.finish_reason === 'content_filter') refused = true;
      if (choice?.finish_reason) finished = true;
      if (event.usage) usage = event.usage;
    }
  } catch (error) {
    if (!signal?.aborted || !finalUsage) throw error;
  }
  if (signal?.aborted && finalUsage) return {choices: [], usage: finalUsage};
  throw Error('モデルの確定応答または利用量を受信できませんでした。');
}
