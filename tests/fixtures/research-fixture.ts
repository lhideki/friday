import assert from 'node:assert/strict';
import type {Provider} from '../../src/contracts/index.ts';
import {loadProvider} from '../../src/models/provider.ts';
import {counter, styleEdit} from './artifact-fixture.ts';

export interface DecisionRequest {
  model: string;
  input: string;
  questions: {name: string; type: string; choices: {value: string}[]}[];
}
interface SearchRequest {
  model: string;
  input: string;
  max_tool_calls: number;
  max_output_tokens: number;
  reasoning: {effort: string};
  store: boolean;
  parallel_tool_calls: boolean;
  tool_choice: string;
  tools: {type: string}[];
}
interface Schema {
  required: string[];
  properties: Record<string, Schema>;
  enum: string[];
  additionalProperties: boolean;
}
export interface ChatRequest<Content = string> {
  model: string;
  messages: {content: Content}[];
  reasoning_effort?: string;
  max_completion_tokens: number;
  response_format: {json_schema: {name: string; schema: Schema}};
}
export interface ToolRequest {
  model: string;
  input: string;
  store: boolean;
  reasoning: {effort: string};
  text: {format: {name: string; type: string; strict: boolean; schema: Schema}};
  tools?: {type: string; name: string; strict: boolean; parameters: Schema}[];
  max_output_tokens: number;
  parallel_tool_calls?: boolean;
}
interface RecordedChat {
  task: string;
  prompt: string;
  schema: Schema;
  model: string;
  effort?: string;
  limit: number;
}
export type Assess = (body: DecisionRequest, init: RequestInit) => unknown;
export type Replies = Record<string, object>;

export function requestBody<T>(init: RequestInit): T {
  if (typeof init.body !== 'string') assert.fail('モデルへの送信内容が空です。');
  return JSON.parse(init.body);
}

export function generationRequest(init: RequestInit) {
  const body = requestBody<ChatRequest | ToolRequest>(init);
  const {name, schema} = 'text' in body ? body.text.format : body.response_format.json_schema;
  return {
    task: name.split('_').at(-1)!,
    prompt: 'text' in body ? body.input : body.messages[0].content,
    schema,
    model: body.model,
    effort: 'text' in body ? body.reasoning.effort : body.reasoning_effort,
    limit: 'text' in body ? body.max_output_tokens : body.max_completion_tokens
  };
}

export function generationReply(url: string, reply: unknown, input = 120, output = 45, cached = 0, reasoning = 0) {
  const text = JSON.stringify(reply);
  return Response.json(
    url.endsWith('/responses')
      ? {
          status: 'completed',
          output: [{type: 'message', status: 'completed', content: [{type: 'output_text', text}]}],
          usage: {
            input_tokens: input,
            output_tokens: output,
            input_tokens_details: {cached_tokens: cached},
            output_tokens_details: {reasoning_tokens: reasoning}
          }
        }
      : {
          choices: [{message: {content: text}}],
          usage: {
            prompt_tokens: input,
            completion_tokens: output,
            prompt_tokens_details: {cached_tokens: cached},
            completion_tokens_details: {reasoning_tokens: reasoning}
          }
        }
  );
}

function assertConnected(api: Provider): asserts api is Required<Provider> {
  assert.ok(api.complete && api.decide && api.refresh);
}

function styleReply(prompt: string) {
  const css = [];
  if (prompt.includes('"touch"')) css.push('button{min-height:48px;min-width:48px}');
  if (prompt.includes('"controlText"')) css.push('button{font-size:16px}');
  if (prompt.includes('"focusRing"')) css.push('button:focus-visible{outline:3px solid navy}');
  return styleEdit(css.join(''));
}

function adjustmentReply(actions: string[]) {
  const selected: Record<string, string> = {
    touch: '48px',
    focusRing: '3px',
    controlText: '16px',
    reading: 'line',
    headings: 'number'
  };
  return Object.fromEntries(actions.map(key => [key, selected[key]]));
}

export function decisionResponse(choice = 'standard', confidence = 0.94) {
  return {
    model: 'gpt-6-luna',
    answers: [
      {
        name: 'focus',
        type: 'choice',
        choice,
        confidence,
        probabilities: [
          {value: 'standard', probability: choice === 'standard' ? confidence : 1 - confidence},
          {value: 'attention', probability: choice === 'attention' ? confidence : 1 - confidence}
        ]
      }
    ],
    usage: {input_tokens: 100, output_tokens: 0, input_tokens_details: {cached_tokens: 10, cache_write_tokens: 20}}
  };
}

export function searchResponse() {
  const text = 'テスト資料の知見を要約しました。[1]';
  const cite = {
    type: 'url_citation',
    url: 'https://example.com/source',
    title: '検証用資料',
    start_index: text.indexOf('['),
    end_index: text.length
  };
  return {
    status: 'completed',
    output: [
      {type: 'web_search_call', status: 'completed', action: {type: 'search'}},
      {type: 'message', content: [{type: 'output_text', text, annotations: [cite]}]}
    ],
    usage: {input_tokens: 110, output_tokens: 50, input_tokens_details: {cached_tokens: 10}}
  };
}

export async function fakeProvider(
  answer: (body: SearchRequest) => unknown = searchResponse,
  overrides: Replies = {},
  assess: Assess = body => {
    const response = decisionResponse();
    if (body.questions[0]?.name === 'routing') response.answers[0].name = 'routing';
    return response;
  },
  intercept?: (url: string, init: RequestInit) => Response | undefined
) {
  const searches: SearchRequest[] = [],
    chats: RecordedChat[] = [],
    decisions: DecisionRequest[] = [];
  const replies: Replies = {
    TOOLREVIEW: {approve: true, note: '後続の処理に利用できます。'},
    VERIFIER: {note: '検査記録と要件を照合しました。'},
    OBSERVER: {note: '検査結果を確認し、使いやすさの改善を優先します。', priority: 'default'},
    REPORTER: {note: '検査の結果と残る確認事項をまとめました。', document: ''},
    ...counter,
    A1: {note: '助言です。'},
    Q1: {note: '技術査読の所見です。'},
    U1: {note: '初回の所見です。'},
    U2: {note: '保存の所見です。'},
    U3: {note: 'スマホの所見です。'},
    ...overrides
  };
  const provider = await loadProvider(
    () => 'fake',
    async (url, init) => {
      if (url.endsWith('/models')) return Response.json({data: [{id: 'gpt-6.2-sol'}, {id: 'gpt-6-luna'}]});
      if (url.endsWith('/decisions')) {
        const body = requestBody<DecisionRequest>(init);
        decisions.push(body);
        const response = await assess(body, init);
        return response instanceof Response ? response : Response.json(response);
      }
      if (url.endsWith('/responses') && requestBody<SearchRequest>(init).tools?.[0]?.type === 'web_search') {
        const body = requestBody<SearchRequest>(init);
        searches.push(body);
        return Response.json(await answer(body));
      }
      if (!url.endsWith('/chat/completions') && !url.endsWith('/responses')) throw Error('意図しない接続先');
      const intercepted = intercept?.(url, init);
      if (intercepted) return intercepted;
      const chat = generationRequest(init);
      const {task, schema, prompt} = chat;
      chats.push(chat);
      const reply =
        task === 'ESTIMATE' && !replies.ESTIMATE
          ? {
              strategy: schema.properties.strategy.enum[0],
              repairPercent: 100,
              difficulty: 'standard',
              workMinutes: 22,
              timeReason: '分担と再検査の時間を見込みます。',
              reason: '作業を分担します。',
              budgetReason: '統合作業の費用を見込みます。'
            }
          : task === 'T2' && schema.properties.edits
            ? (overrides.adjustment ?? styleReply(prompt))
            : ['T2', 'T4'].includes(task) && schema.required.every(key => schema.properties[key].enum)
              ? (overrides.adjustment ?? adjustmentReply(schema.required))
              : replies[task];
      const answerForStep =
        reply && 'fleet' in reply && !schema.properties.fleet
          ? Object.fromEntries(Object.entries(reply).filter(([key]) => key !== 'fleet'))
          : reply;
      if (answerForStep && schema.properties.lead && !('lead' in answerForStep))
        return generationReply(url, {...answerForStep, lead: 'discussion'});
      return generationReply(
        url,
        task === 'REPORTER' && answerForStep && !schema.properties.document
          ? {note: (answerForStep as {note: string}).note}
          : answerForStep
      );
    }
  );
  assertConnected(provider);
  return {provider, searches, chats, decisions};
}
