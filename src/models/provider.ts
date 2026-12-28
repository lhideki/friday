import type {Provider, Send} from '../contracts/index.ts';
import {taxonomy} from '../fleet/taxonomy.ts';
import {openAIKey} from '../platform/keychain.ts';
import {searchWeb} from '../tools/web-search.ts';
import {availability, openAIModels, openAIVersion} from './catalog.ts';
import {decide} from './decisions.ts';
import {httpFailure} from './http-error.ts';
import {responseFormat} from './request.ts';
import {chatBody} from './stream.ts';
import {generateResponse} from './responses.ts';

const source = 'https://api.openai.com';

export async function loadProvider(readKey = openAIKey.read, request: Send = fetch): Promise<Provider> {
  const key = readKey();
  if (!key) return {catalog: taxonomy.catalog};

  // Only this closure sees the key. The model catalog and each API operation
  // receive no credentials or configurable destination.
  const send: Send = (path, options) =>
    request(source + '/v1' + path, {
      ...options,
      redirect: 'error',
      headers: {authorization: 'Bearer ' + key, ...(options.body ? {'content-type': 'application/json'} : {})}
    });
  const api: Provider = {
    catalog: {source, live: true, version: openAIVersion, models: structuredClone(openAIModels)},
    async complete(call) {
      const {model, prompt, parts = [], limit, signal, task, workflow, system, webSearch, shell, adjustments} = call;
      const choice = api.catalog.models.find(m => m.id === model);
      if (!choice || choice.decisionOnly || system === 'system1')
        throw Error('生成に使用できないモデルまたは API です。');
      const effort = call.effort ?? (webSearch && choice.efforts?.includes('low') ? 'low' : choice.effort);
      if (effort !== undefined && !choice.efforts?.includes(effort)) throw Error('このモデルで指定できない推論量です');
      if (webSearch) {
        if (!choice.webSearch) throw Error('Web 検索非対応のモデルです。');
        return searchWeb(send, {...call, effort});
      }
      if (shell && !choice.tools) throw Error('このモデルではシェルを使用できません。');
      const format = call.format ?? responseFormat(task ?? '', workflow, adjustments);
      // Keep the entire shell turn on Responses, including the final reply.
      if (shell || call.api === 'responses') return generateResponse(send, {...call, effort, format});
      const content = parts.length ? [{type: 'text', text: prompt}, ...parts] : prompt;
      const result = await send('/chat/completions', {
        method: 'POST',
        signal,
        body: JSON.stringify({
          model,
          reasoning_effort: effort,
          response_format: format,
          messages: [{role: 'user', content}],
          max_completion_tokens: limit,
          ...(call.onTrace ? {stream: true, stream_options: {include_usage: true}} : {})
        })
      });
      if (!result.ok) throw await httpFailure(result, 'chat', model);
      const {choices, usage} = await chatBody(result, call.onTrace, signal);
      return {
        text: choices?.[0]?.message?.content,
        input: usage?.prompt_tokens,
        output: usage?.completion_tokens,
        reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens,
        cached: usage?.prompt_tokens_details?.cached_tokens ?? 0,
        write:
          usage?.prompt_tokens_details?.cache_write_tokens ?? usage?.prompt_tokens_details?.cache_creation_tokens ?? 0
      };
    },
    async decide(call) {
      if (
        !api.catalog.models.some(m => m.id === call.model && m.decisions) ||
        call.body?.model !== call.model ||
        call.effort != null
      )
        throw Error('判定モデルまたは推論量の指定が不正です。');
      return decide(send, call);
    }
  };
  await availability(api, send);
  return api;
}
