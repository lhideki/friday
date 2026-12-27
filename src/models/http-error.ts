import type {Send} from '../contracts/index.ts';
import {isRecord} from '../shared/guards.ts';

const endpoints = {chat: 'Chat Completions', decisions: 'Decisions API', responses: 'Responses API'};
type Endpoint = keyof typeof endpoints;
const causes = new Map([
  ['invalid_json_schema', '応答形式のスキーマが無効です。'],
  ['invalid_function_parameters', 'ツールの引数の定義が無効です。'],
  ['unsupported_parameter', 'このモデルでは指定した項目を使用できません。'],
  ['unsupported_value', 'このモデルでは指定した値を使用できません。'],
  ['missing_required_parameter', '必須の項目が不足しています。'],
  ['invalid_value', '指定した値が無効です。'],
  ['context_length_exceeded', '入力と出力の合計がモデルの上限を超えています。'],
  ['model_not_found', '指定したモデルを利用できません。'],
  ['invalid_request_error', 'リクエストの形式や設定を確認してください。']
]);

// An API error can quote the submitted data, a tool program, or credentials.
// Only local labels and allowlisted codes/parameters may enter the journal.
const params = [
  'response_format',
  'text.format',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'reasoning_effort',
  'reasoning.effort',
  'reasoning',
  'max_tokens',
  'max_completion_tokens',
  'max_output_tokens',
  'messages',
  'model',
  'input',
  'questions'
];
function diagnostic(payload: unknown) {
  if (!isRecord(payload) || !isRecord(payload.error)) return;
  const {code, type, param, message} = payload.error;
  const parameter =
    typeof param === 'string'
      ? params.find(p => param === p || param.startsWith(p + '.') || param.startsWith(p + '['))
      : undefined;
  const reason =
    typeof code === 'string' && causes.has(code)
      ? code
      : typeof message === 'string' && message.startsWith('Invalid schema for response_format')
        ? 'invalid_json_schema'
        : typeof message === 'string' && message.startsWith('Invalid schema for function')
          ? 'invalid_function_parameters'
          : type === 'invalid_request_error'
            ? type
            : undefined;
  const conflict =
    parameter === 'reasoning_effort' &&
    typeof message === 'string' &&
    message.startsWith('Function tools with reasoning_effort are not supported');
  return {parameter, reason, conflict};
}

export class ModelHttpError extends Error {
  readonly status: number;
  readonly api: Endpoint;
  readonly model: string;
  readonly parameter?: string;
  readonly code?: string;
  get details() {
    return {api: this.api, model: this.model, httpStatus: this.status, errorCode: this.code, parameter: this.parameter};
  }
  constructor(status: number, api: Endpoint, model: string, payload?: unknown) {
    const info = diagnostic(payload);
    const reason = info?.conflict
      ? 'このモデルでは関数ツールと推論量を同時に指定できません。'
      : info?.reason && causes.get(info.reason);
    const label = [endpoints[api], model, 'HTTP ' + status, info?.parameter, info?.reason].filter(Boolean).join(' · ');
    super(label + '。' + (reason || 'モデルの呼び出しに失敗しました。'));
    this.status = status;
    this.api = api;
    this.model = model;
    this.parameter = info?.parameter;
    this.code = info?.reason;
  }
}

export async function httpFailure(response: Awaited<ReturnType<Send>>, api: Endpoint, model: string) {
  let payload: unknown;
  if (response.status === 400) {
    try {
      payload = await response.json();
    } catch {
      // A proxy can return an empty body or HTML. Preserve the HTTP status.
    }
  }
  return new ModelHttpError(response.status, api, model, payload);
}
