import type {ModelCall, ModelReply, Send} from '../contracts/index.ts';
import {isRecord} from '../shared/guards.ts';
import {shellFunction, shellReply} from '../tools/shell/sdk.ts';
import {responseBody} from './stream.ts';
import {httpFailure} from './http-error.ts';

function attachment(part: object) {
  if (isRecord(part)) {
    if (part.type === 'image_url' && isRecord(part.image_url) && typeof part.image_url.url === 'string')
      return {type: 'input_image', image_url: part.image_url.url, detail: part.image_url.detail};
    if (part.type === 'file' && isRecord(part.file) && typeof part.file.file_data === 'string')
      return {type: 'input_file', filename: part.file.filename, file_data: part.file.file_data};
  }
  throw Error('添付ファイルの形式を確認してください。');
}

// A function is an offer to the local SDK, never a hosted shell or web search.
// Each request is self-contained, with no remote state or implicit continuation.
export async function generateResponse(
  send: Send,
  {model, prompt, parts = [], limit, signal, effort, shell, format, onTrace}: ModelCall
): Promise<ModelReply> {
  const input = parts.length
    ? [{role: 'user', content: [{type: 'input_text', text: prompt}, ...parts.map(attachment)]}]
    : prompt;
  const response = await send('/responses', {
    method: 'POST',
    signal,
    body: JSON.stringify({
      model,
      input,
      store: false,
      reasoning: effort ? {effort, ...(onTrace && effort !== 'none' ? {summary: 'auto'} : {})} : undefined,
      text: format ? {format: {type: format.type, ...format.json_schema}} : undefined,
      ...(shell ? {tools: [shellFunction], parallel_tool_calls: false} : {}),
      max_output_tokens: limit,
      ...(onTrace ? {stream: true} : {})
    })
  });
  if (!response.ok) throw await httpFailure(response, 'responses', model);
  const {output, usage, status, incomplete_details} = await responseBody(response, onTrace);
  // Preserve metering even on refusals and truncated replies. Never run a
  // partial command, a second command, or a command mixed with other output.
  const reply: ModelReply = {
    input: usage?.input_tokens,
    output: usage?.output_tokens,
    reasoningTokens: usage?.output_tokens_details?.reasoning_tokens,
    cached: usage?.input_tokens_details?.cached_tokens ?? 0,
    write: usage?.input_tokens_details?.cache_write_tokens ?? usage?.input_tokens_details?.cache_creation_tokens ?? 0
  };
  // Reaching a numeric limit is not evidence of truncation. Surface only
  // the provider's explicit reason for a text response, never a refusal,
  // pending tool call or any of its content.
  if (
    !shell &&
    status === 'incomplete' &&
    incomplete_details?.reason === 'max_output_tokens' &&
    Array.isArray(output) &&
    output.every(
      item =>
        item?.type === 'reasoning' ||
        (item?.type === 'message' &&
          Array.isArray(item.content) &&
          item.content.every((part: unknown) => isRecord(part) && part.type === 'output_text'))
    )
  )
    reply.incomplete = 'max_output_tokens';
  if (status !== 'completed' || !Array.isArray(output)) return reply;
  // A preamble explicitly marked as commentary is not the final answer.
  const items = output.filter(
    item =>
      item?.type !== 'reasoning' &&
      !(
        item?.type === 'message' &&
        item.phase === 'commentary' &&
        item.status === 'completed' &&
        Array.isArray(item.content) &&
        item.content.every((part: unknown) => isRecord(part) && part.type === 'output_text')
      )
  );
  if (items.length !== 1 || !items[0] || (items[0].status && items[0].status !== 'completed')) return reply;
  const [item] = items;
  if (shell && item.type === 'function_call') reply.shellCall = shellReply(items);
  if (
    item.type === 'message' &&
    (item.phase == null || item.phase === 'final_answer') &&
    Array.isArray(item.content) &&
    item.content.length === 1 &&
    item.content[0]?.type === 'output_text' &&
    typeof item.content[0].text === 'string'
  )
    reply.text = item.content[0].text;
  return reply;
}
