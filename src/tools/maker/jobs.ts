import type {AgentOutput, Requests, Run, Task, ToolRequest} from '../../contracts/index.ts';
import type {Runtime} from '../../runtime/runtime.ts';
import {contractKey, requestEnabled} from './contract.ts';
import {draftFor, inspectTool, lookupTool, stageTool, issuedTool, recordUse} from './library.ts';

export function queueTool(runtime: Runtime, s: Run, t: Task, request: ToolRequest) {
  if (!s.plan.config.agentTools || !requestEnabled(t, s.plan)) return;
  const requests = (s.requests ??= []);
  const key = contractKey(request);
  const prior = requests.find(q => q.toolRequest && contractKey(q.toolRequest) === key);
  runtime.record(
    s,
    'tool_proposed',
    request.name +
      (request.previous ? ' の改善' : ' の作成') +
      (t.role === 'Manager' ? 'を Manager が提案しました。' : 'を Manager に申請しました。'),
    {
      agent: t.agent,
      instance: t.instance,
      task: t.id,
      role: t.role,
      target: 'Manager'
    }
  );
  if (prior) {
    prior.from = [...new Set([...(prior.from ?? []), t.id])];
    return;
  }
  const reason = (request.previous ? '改善依頼　' : '作成依頼　') + request.name;
  requests.push({role: 'Manager', reason, from: [t.id], toolRequest: request});
}

export function contextFor(s: Run, t: Task) {
  return {run: s.id, rev: s.rev, iteration: s.iteration, actor: t.instance, task: t.id};
}

// Lookup is both task-scoped and revision-scoped. A hash in a prompt
// or a previous run's version alone cannot grant execution rights.
export function grantedTool(runtime: Runtime, s: Run, t: Task, toolId: string) {
  const approval = s.plan.tasks.find(
    dep =>
      t.deps.includes(dep.id) &&
      s.done.includes(dep.id) &&
      dep.workflow === 'tool-check' &&
      dep.receipt?.passed &&
      dep.receipt.id === toolId
  );
  if (!s.plan.config.agentTools || !t.agentTools || !approval?.join?.targets?.includes(t.id))
    throw Error('担当への配布記録がありません。');
  const ctx = contextFor(s, t);
  const issued = issuedTool(runtime.db, ctx, toolId);
  return {...issued, record: () => recordUse(runtime.db, ctx, toolId)};
}

export function toolInspection(runtime: Runtime, s: Run, t: Task) {
  const request = t.join?.toolRequest;
  if (!request || t.workflow !== 'tool-check') return;
  if (s.plan.tasks.find(source => source.id === t.deps[0])?.toolUnavailable) return;
  const {program, cached} = draftFor(runtime.db, contextFor(s, t), request);
  // A hit is replayed locally. Never send an earlier run's source to a model.
  return cached ? undefined : {source: program.command};
}

export async function performToolJob(
  runtime: Runtime,
  s: Run,
  t: Task,
  request: Requests,
  signal: AbortSignal,
  generate: () => Promise<AgentOutput | undefined>
) {
  const spec = t.join?.toolRequest;
  const manager = s.plan.tasks.find(job => job.id === 'T1' && job.role === 'Manager');
  if (
    !manager ||
    t.join?.via !== manager.instance ||
    !spec ||
    !s.plan.config.agentTools ||
    !s.plan.catalog.live ||
    t.webSearch
  )
    throw Error('ツール作成の依頼がありません。');
  const ctx = contextFor(s, t);
  delete t.toolUnavailable;
  delete t.receipt;
  const skip = () => {
    const amount = s.unsent?.[t.id];
    if (!s.unsent || amount !== request.ceiling) throw Error('ツールの予約を確認できません。');
    s.unsent[t.id] = 0;
    s.reserved -= amount;
  };
  if (t.role === 'ToolMaker' && t.workflow === 'maker') {
    const reviewer = s.plan.tasks.find(other => other.workflow === 'tool-check' && other.deps.includes(t.id));
    if (!reviewer || reviewer.instance === t.instance || reviewer.role !== 'Verifier')
      throw Error('独立した検査担当が必要です。');
    const cached = lookupTool(runtime.db, spec);
    if (cached) skip();
    const candidate = cached?.program ?? (await generate());
    signal.throwIfAborted();
    if (
      !candidate ||
      !('command' in candidate) ||
      !stageTool(runtime.db, contextFor(s, reviewer), spec, candidate, cached?.receipt.id)
    ) {
      t.toolUnavailable = true;
      runtime.record(s, 'tool_rejected', '検査可能なツールを作成できなかったため、配布せずに続けます。', {
        agent: t.agent,
        role: t.role,
        instance: t.instance,
        task: t.id
      });
      return;
    }
    runtime.record(s, 'tool_staged', cached ? '保存済みの版を再検査します。' : '作成した処理を独立検査に渡します。', {
      agent: t.agent,
      role: t.role,
      instance: t.instance,
      task: t.id
    });
    return;
  }
  if (t.role !== 'Verifier' || t.workflow !== 'tool-check') throw Error('ツールを検査する権限がありません。');
  if (s.plan.tasks.find(source => source.id === t.deps[0])?.toolUnavailable) {
    skip();
    t.toolUnavailable = true;
    return;
  }
  const draft = draftFor(runtime.db, ctx, spec);
  if (draft.cached) skip();
  const verdict = draft.cached ? undefined : await generate();
  const from = (t.join?.from ?? []).map(id => s.plan.tasks.find(other => other.id === id)?.instance ?? id);
  const receipt = await inspectTool(
    runtime.db,
    ctx,
    spec,
    from,
    verdict && 'verdict' in verdict ? verdict : undefined,
    signal
  );
  t.receipt = receipt;
  const result = receipt.passed
    ? receipt.reused
      ? '再検査済みの版を配布します。'
      : '検査に合格した版を配布します。'
    : '検査を通らなかったため、この版は配布しません。';
  runtime.record(
    s,
    receipt.passed ? 'tool_published' : 'tool_rejected',
    receipt.name + ' v' + receipt.version + '　' + result,
    {agent: t.agent, role: t.role, instance: t.instance, task: t.id, receipt, targets: t.join?.targets}
  );
}
