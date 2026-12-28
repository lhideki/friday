import type {Model as SDKModel} from '@openai/agents-core';
import {Agent, Runner, setTracingDisabled, Usage} from '@openai/agents-core';
import {AsyncLocalStorage} from 'node:async_hooks';
import type {AgentCall, ModelCall, ModelReply, Provider} from '../contracts/index.ts';
import {roleLabel} from '../shared/roles.ts';
import type {ShellSession} from '../tools/shell/sdk.ts';

interface AgentTurn {
  provider: Provider;
  call: ModelCall;
  instance: string;
  role: string;
  decision: boolean;
  sent: boolean;
  input: string;
  result?: ModelReply;
  shell?: ShellSession;
  beforeSend?: () => void;
}

// Friday owns the journal and budget. SDK tracing, implicit model selection,
// automatic retries and unreserved continuations would bypass that boundary.
setTracingDisabled(true);
const turn = new AsyncLocalStorage<AgentTurn>();

class FleetAgent extends Agent {
  override async getAllTools(...args: Parameters<Agent['getAllTools']>) {
    const tools = await super.getAllTools(...args);
    const shell = turn.getStore()?.shell;
    return shell ? [...tools, shell.tool] : tools;
  }
}

function createAgent(role: string, instance: string) {
  const name = roleLabel(role);
  const model: SDKModel = {
    async getResponse(request) {
      const current = turn.getStore();
      if (
        !current ||
        current.instance !== instance ||
        current.role !== role ||
        (current.sent && !current.shell) ||
        request.handoffs.length ||
        request.tools.length !== (current.shell ? 1 : 0) ||
        (current.shell &&
          (request.tools[0].type !== 'shell' ||
            request.tools[0].name !== current.shell.tool.name ||
            request.tools[0].environment?.type !== 'local')) ||
        request.systemInstructions !== name
      )
        throw Error('エージェントの実行条件が変わりました。');
      const {provider, call, decision} = current;
      const input = request.input;
      if (
        typeof input === 'string' ||
        input.length !== (current.sent ? 3 : 1) ||
        !('role' in input[0]) ||
        input[0].role !== 'user' ||
        input[0].content !== current.input
      )
        throw Error('承認された入力と一致しません。');
      const binding = {...call, signal: call.signal, instance, role, agentName: request.systemInstructions};
      call.signal?.throwIfAborted();
      const follow = current.sent;
      if (decision ? !provider.decide : !provider.complete) throw Error('モデルの接続を確認してください。');
      const suffix = follow ? current.shell!.finish(input[1], input[2]) : '';
      if (!follow) current.beforeSend?.();
      current.sent = true;
      const result = decision
        ? await provider.decide!({...binding, body: JSON.parse(input[0].content)})
        : await provider.complete!({...binding, prompt: input[0].content + suffix, shell: !!current.shell && !follow});
      // Preserve the original meter, including missing usage, tool costs,
      // decision probabilities and citations. The SDK only sees the reply.
      current.result = result;
      call.signal?.throwIfAborted();
      const reply = decision ? JSON.stringify(result.answers ?? []) : result.text;
      const usage = new Usage({
        requests: 1,
        inputTokens: result.input ?? 0,
        outputTokens: result.output ?? 0,
        totalTokens: (result.input ?? 0) + (result.output ?? 0)
      });
      if (current.shell && !follow && result.shellCall) {
        // begin() owns this meter. It must never stand in for a missing
        // follow-up reply if the SDK aborts during or after the tool.
        delete current.result;
        return {usage, output: [current.shell.begin(result)]};
      }
      return {
        usage,
        output: [
          {
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{type: 'output_text', text: typeof reply === 'string' ? reply : ''}]
          }
        ]
      };
    },
    getStreamedResponse() {
      throw Error('未予約のストリーミングは実行できません。');
    }
  };
  return new FleetAgent({name, instructions: name, model, modelSettings: {retry: {maxRetries: 0}}});
}

// An SDK agent has one stable identity for the run. Several assignments
// may share it. Concurrent runs, copies and questions have separate turns.
export class AgentFleet {
  #scopes = new Map<string, Map<string, ReturnType<typeof createAgent>>>();
  #runner = new Runner({tracingDisabled: true, traceIncludeSensitiveData: false});
  agent(scope: string, role: string, instance: string) {
    if (!scope || !role || !instance) throw Error('実行と担当の識別子が必要です。');
    if (!this.#scopes.has(scope)) this.#scopes.set(scope, new Map());
    const roster = this.#scopes.get(scope)!;
    const key = JSON.stringify([role, instance]);
    if (!roster.has(key)) roster.set(key, createAgent(role, instance));
    return roster.get(key)!;
  }
  async invoke(
    provider: Provider,
    scope: string,
    role: string,
    instance: string,
    {beforeSend, onCancelled, ...call}: AgentCall,
    shell?: ShellSession
  ): Promise<ModelReply> {
    const actor = this.agent(scope, role, instance);
    const decision = call.purpose === 'decision';
    const input = decision ? JSON.stringify(call.body) : call.prompt;
    if (typeof input !== 'string') throw Error('エージェントへの入力が必要です。');
    if (shell && (decision || call.webSearch)) throw Error('この呼び出しではシェルを使用できません。');
    const current: AgentTurn = {provider, role, instance, call, decision, input, sent: false, shell, beforeSend};
    try {
      const run = await turn.run(current, () =>
        this.#runner.run(actor, input, {maxTurns: shell ? 2 : 1, signal: call.signal})
      );
      call.signal?.throwIfAborted();
      if (run.lastAgent !== actor || !current.result) throw Error('エージェントの出力を確認できません。');
      if (decision || typeof current.result.text !== 'string') return current.result;
      return {...current.result, text: run.finalOutput};
    } catch (error) {
      // The SDK can reject a cancelled turn after the provider has already
      // returned its meter. Settle it without accepting the output.
      if (call.signal?.aborted && current.result) onCancelled?.(current.result);
      throw error;
    }
  }
  release(scope: string) {
    this.#scopes.delete(scope);
  }
  clear() {
    this.#scopes.clear();
  }
}
