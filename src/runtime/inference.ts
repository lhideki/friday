import {prepareLocal} from './local-operations.ts';
import {assessmentEnabled, readFit} from '../agents/fleet-review.ts';
import {parseResearch} from '../tools/web-search.ts';
import {readToolDecline, readToolRequest, requestEnabled, requestIntent} from '../tools/maker/contract.ts';
import {executeChore, ShellSession} from '../tools/shell/sdk.ts';
import {designChecks} from '../workflows/artifact.ts';
import type {
  AgentOutput,
  ArtifactSpec,
  DecisionOutcome,
  EventDetail,
  ModelReply,
  Requests,
  ReservedCall,
  Run,
  Task,
  Usage
} from '../contracts/index.ts';
import {receiveNotice} from '../fleet/dispatch.ts';
import {applyFocus, focusInstruction} from '../models/agent-models.ts';
import {interpretDecision, mockDecision} from '../models/decisions.ts';
import {parseDecision} from '../models/response.ts';
import {ResponseProblem} from '../models/schema.ts';
import {metered} from '../models/usage.ts';
import {primaryRole} from '../shared/roles.ts';
import type {Runtime} from './runtime.ts';

type Invocation = {assessment?: DecisionOutcome; output?: AgentOutput};
type Metadata = EventDetail & {api: string; model: string; instance: string; agent: string; task: string};

export function rejectedTool(error: unknown, taskId: string) {
  if (!(error instanceof Error) || !('invalidTask' in error) || error.invalidTask !== taskId) throw error;
  return {rejected: 'outputLimit' in error && error.outputLimit ? 'output_limit' : 'format'};
}

// Reserve a job before launch, but keep track of exactly which calls were
// sent. A cancellation during the first call cannot charge the second one.
export function releaseUnsent(s: Run) {
  for (const amount of Object.values(s.unsent ?? {})) s.reserved -= amount;
  s.unsent = {};
}

export async function infer(
  runtime: Runtime,
  s: Run,
  task: Task,
  requests: Requests,
  signal: AbortSignal,
  batch: number
): Promise<AgentOutput | undefined> {
  const {catalog} = s.plan;
  const {decision, generation} = requests;
  if (!generation || !s.unsent) throw Error('推論の予約がありません。');
  const unsent = s.unsent;
  const owner = {task: task.id, agent: task.agent, instance: task.instance, batch};
  const describe = ({purpose, api, model, system, effort, effortReason, ceiling}: ReservedCall): Metadata => ({
    ...owner,
    purpose,
    api,
    model,
    system,
    effort,
    effortReason,
    cap: ceiling
  });
  async function invoke(call: ReservedCall): Promise<Invocation> {
    signal.throwIfAborted();
    const first = call.purpose === 'decision';
    const allowance = call.shellAllowance;
    let cap = call.ceiling - (allowance?.follow ?? 0);
    let meta = {...describe(call), cap};
    if (catalog.live) {
      if (!first && task.subscription) receiveNotice(runtime, s, task, call);
      if (call.received?.length)
        meta.received = call.received.map(({task, kind, message}) => {
          if (!s.results[task] || !s.done.includes(task)) throw Error('引き渡し元の完了記録がありません。');
          return {task, kind, event_id: s.results[task], ...(message ? {message} : {})};
        });
      if ((unsent[task.id] ?? -1) < cap + (allowance?.follow ?? 0)) throw Error('呼び出しの予約額が不足しています。');
    }
    if (!first && s.localOperations) {
      await prepareLocal(runtime, s, task, call, signal);
      signal.throwIfAborted();
    }
    const beforeSend = () => {
      if (catalog.live) unsent[task.id] -= cap;
      runtime.record(s, 'model_call', task.id + ' · ' + (first ? '判定' : '生成') + ' · ' + call.model, meta);
    };
    // An event's cap is a monetary reservation. The observations database
    // groups by the task capability (e.g. cap.author) instead.
    const observed = {...task, ...meta, cap: task.cap};
    let begin = performance.now();
    let result: ModelReply | undefined, usage: Usage;
    if (catalog.live) {
      try {
        if (!runtime.provider) throw Error('推論先が未設定です。');
        const model = catalog.models.find(m => m.id === call.model);
        if (!model) throw Error('モデル構成が変わりました。');
        const measure = (reply: ModelReply) => metered(model, call, task, reply, Math.round(performance.now() - begin));
        const shell =
          allowance &&
          new ShellSession({
            execute: executeChore(runtime, s, task, signal, batch),
            settle(reply) {
              const partial = measure(reply);
              runtime.settle(s, meta, partial, cap);
              // This is a metered intermediate reply, not a verified result.
              const step = {...observed, id: task.id + '/shell'};
              runtime.observations.add(s, step, batch, partial.latencyMs, null, partial);
              if (partial.cost > cap) throw Error('予約額超過');
            },
            send() {
              signal.throwIfAborted();
              if (!['running', 'pausing'].includes(s.status) || unsent[task.id] !== allowance.follow)
                throw Error('追加の生成を停止しました。');
              cap = allowance.follow;
              unsent[task.id] = 0;
              meta = {...describe(call), cap};
              runtime.record(s, 'model_call', task.id + ' · シェル結果の確認 · ' + call.model, meta);
              begin = performance.now();
            }
          });
        result = await runtime.agents.invoke(
          runtime.provider,
          s.id,
          primaryRole(task),
          task.instance,
          {
            ...call,
            signal,
            beforeSend,
            onCancelled: reply => runtime.settle(s, meta, measure(reply), cap),
            ...(!first && runtime.liveTrace
              ? {
                  onTrace: (kind, text) => {
                    if (!signal.aborted)
                      runtime.traces.add(
                        s.id,
                        s.seq,
                        s.ms + (s.clock ? Math.max(0, Date.now() - s.clock) : 0),
                        task.instance,
                        task.id,
                        kind,
                        text
                      );
                  }
                }
              : {})
          },
          shell
        );
        if (!first) requests.shellOutcome = shell?.outcome ?? 'notOffered';
        if (!signal.aborted && allowance && unsent[task.id] === allowance.follow) {
          unsent[task.id] = 0;
          s.reserved -= allowance.follow;
        }
        usage = measure(result);
      } catch (error) {
        if (signal.aborted) throw error;
        runtime.observations.add(s, observed, batch, Math.round(performance.now() - begin), 0);
        if (
          first &&
          error &&
          typeof error === 'object' &&
          'status' in error &&
          (error.status === 403 || error.status === 404)
        ) {
          // The endpoint explicitly rejected this request. Stop trying it
          // for this run. Never reinterpret a timeout as a free rejection.
          s.reserved -= call.ceiling;
          (s.deniedDecisions ??= []).push(call.model);
          runtime.record(s, 'decision_skipped', '判定 API が利用できないため、生成の基本設定を使用します。', {
            ...meta,
            httpStatus: error.status
          });
          return {};
        }
        throw error;
      }
    } else {
      beforeSend();
      usage = {
        latencyMs: 0,
        input: first ? (call.input ?? 0) : task.input + (task.attachmentTokens ?? 0),
        output: first ? 0 : task.output,
        toolCost: first ? 0 : (task.toolCost ?? 0),
        cost: call.expected
      };
    }
    if (first && !signal.aborted)
      usage.assessment = result ? interpretDecision(result, call.model) : mockDecision(task);
    runtime.settle(s, meta, usage, cap);
    signal.throwIfAborted();
    if (usage.cost > cap) throw Error('予約額超過');
    if (first) {
      const answer = usage.assessment!;
      if (catalog.live)
        runtime.observations.add(s, observed, batch, usage.latencyMs, Number(answer.status === 'ok'), usage);
      if (answer.status === 'refused') throw Error('判定が拒否されました。');
      return {assessment: answer};
    }
    if (!result) return {};
    let output: AgentOutput;
    const offer = requestEnabled(task, s.plan);
    const intent = offer ? requestIntent(task, s.plan) : undefined;
    try {
      output = task.webSearch
        ? parseResearch(result)
        : parseDecision(
            task.parallelFor ?? task.id,
            result.text ?? '',
            task.workflow,
            task.adjustments,
            assessmentEnabled(task)
              ? fit => {
                  requests.fit = readFit(task, fit);
                }
              : undefined,
            offer
              ? value => {
                  requests.toolRequest = readToolRequest(value);
                  if (intent === 'consider') requests.toolDecline = readToolDecline(value);
                }
              : undefined,
            !!call.format?.json_schema.schema.properties.lead
          );
    } catch (error) {
      runtime.observations.add(s, observed, batch, usage.latencyMs, 0, usage);
      s.inflight = s.inflight.filter(id => id !== task.id);
      const outputLimit = call.limit !== undefined && usage.output >= call.limit;
      const reason = task.webSearch
        ? (usage.searchCalls ?? 0) > 1
          ? '応答内の検索件数が1回の上限を超えました。'
          : result.searched
            ? '有効な出典を確認できませんでした。'
            : '検索の正常終了を確認できませんでした。'
        : outputLimit
          ? '出力上限に達しました(' + call.limit + ' トークン)。内容を簡潔にし、JSON を最後まで完成させてください。'
          : error instanceof ResponseProblem
            ? error.message
            : error instanceof SyntaxError
              ? 'JSON を解析できませんでした。前置きや補足を省き、指定の JSON だけを返してください。'
              : '応答の項目または値が仕様と一致しません。必須項目と型を確認してください。';
      runtime.record(s, 'invalid', task.id + ' · ' + reason, meta);
      throw Object.assign(Error('invalid response'), {invalidTask: task.id, outputLimit, correction: reason});
    }
    const missingOrder = intent && !requests.toolRequest && !requests.toolDecline;
    if (task.id === 'T1') {
      const unmet =
        task.workflow === 'artifact'
          ? designChecks(output as ArtifactSpec, s.plan.delivery).filter(check => !check.ok)
          : [];
      if (missingOrder && s.plan.config.iterations !== 1 && !s.feedback.some(text => text.includes('toolRequest')))
        unmet.push({
          target: 'T1',
          ok: false,
          name:
            'ToolMaker の toolRequest に短い目的と、入力も期待値も異なる架空の JSON 例を2組指定してください。' +
            (intent === 'consider' ? '見送る場合は decline に理由を記入してください。' : '')
        });
      if (unmet.length) {
        runtime.observations.add(s, observed, batch, usage.latencyMs, 0, usage);
        s.inflight = s.inflight.filter(id => id !== task.id);
        runtime.record(s, 'invalid', '設計に未達の要件があります。' + unmet.map(c => c.name).join(' / '), meta);
        throw Object.assign(Error('incomplete design'), {designIssues: unmet});
      }
    }
    if (missingOrder) requests.toolDecline = '作成依頼の仕様や入力例を確認できませんでした。';
    // A well-formed answer can still fail the requested count, file format
    // or other independent checks. Wait for verification of this batch.
    const pending = ['T2', 'T3'].includes(task.parallelFor ?? task.id) || task.files.includes('answer.json');
    runtime.observations.add(s, observed, batch, usage.latencyMs, pending ? null : 1, usage);
    return {output};
  }

  if (decision) {
    let assessment;
    if (s.deniedDecisions?.includes(decision.model)) {
      unsent[task.id] -= decision.ceiling;
      s.reserved -= decision.ceiling;
      runtime.record(s, 'decision_skipped', 'この実行では判定 API の使用を見送ります。', describe(decision));
    } else assessment = (await invoke(decision)).assessment;
    signal.throwIfAborted();
    if (assessment?.apply) {
      const updated = applyFocus(task, catalog, assessment);
      if (catalog.live) generation.prompt += focusInstruction(task);
      const previousEffort = task.effort;
      generation.effort = updated.effort;
      generation.effortReason = updated.effortReason;
      (task.models ??= {}).generation = updated;
      task.effort = updated.effort ?? undefined;
      task.effortReason = updated.effortReason;
      if (previousEffort !== task.effort)
        runtime.record(s, 'effort_change', task.id + ' · ' + task.effortReason, {
          ...describe(generation),
          previousEffort,
          issues: task.focus ? [task.focus] : [],
          cause: 'decision',
          definition: s.plan
        });
    }
  }
  return (await invoke(generation)).output;
}
