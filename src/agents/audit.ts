import type {Account, BatchAudit, Binding, BudgetAudit, Requests, Run, Task, WorkEstimate} from '../contracts/index.ts';
import {idleTask} from '../fleet/dispatch.ts';
import {isAgentTask} from '../fleet/formation.ts';
import {limitFor} from '../fleet/scaling.ts';
import {strategyBrief} from '../fleet/strategy-brief.ts';
import {generationFor} from '../models/agent-models.ts';
import {remainingWorkBudget, workBudget} from '../shared/question-ledger.ts';
import {canJoin} from '../shared/roles.ts';

const sameBinding = (call: Binding, binding?: Binding) =>
  !!call &&
  !!binding &&
  (['purpose', 'api', 'model', 'system', 'effort', 'expected'] as const).every(key => call[key] === binding[key]);

export function auditBatch(
  s: Run,
  jobs: {t: Task; cap: number; request?: Requests}[],
  estimate?: WorkEstimate,
  continuation?: string
): BatchAudit {
  const brief = s.briefing ?? strategyBrief(s.plan);
  const violations: string[] = [];
  const assigned = s.plan.tasks.filter(isAgentTask);
  const owners = new Set(assigned.map(t => t.instance ?? t.agent));
  if (brief.strategy !== s.plan.resolved) violations.push('編成方式が変更されました');
  if ((!canJoin(s.plan) || brief.allowJoins === false) && assigned.some(t => t.join || t.parallelFor))
    violations.push('途中参加が無効の編成に追加の担当が含まれています。');
  if (brief.strategy === 'single' && owners.size !== 1) violations.push('単一構成で複数の実行者を検出しました。');
  if (s.plan.config.mode !== 'fleet' && new Set(assigned.filter(t => t.quality).map(t => t.model)).size > 1)
    violations.push('共通モデルの指定が一致しません。');
  if (brief.strategy !== 'single' && !s.plan.researchOnly) {
    const [lead, merge] = ['T1', 'T4'].map(id => assigned.find(t => t.id === id));
    if (lead?.role !== 'Manager' || merge?.role !== 'Manager' || lead.agent !== merge.agent)
      violations.push('設計と統合の責任者が一致しません');
  }
  const running = new Set();
  const concurrency = new Map();
  for (const task of s.plan.tasks.filter(t => s.running?.includes(t.id) && t.id !== continuation)) {
    running.add(task.instance ?? task.agent);
    if (isAgentTask(task)) {
      const role = task.primaryRole ?? task.role;
      concurrency.set(role, (concurrency.get(role) ?? 0) + 1);
    }
  }
  if (s.plan.formation?.dispatch?.sync === 'serial' && running.size + jobs.length > 1)
    violations.push('逐次処理の担当が重複しています。');
  for (const {t, cap, request} of jobs) {
    if (estimate) {
      const row = estimate.work.find(w => w.task === t.id);
      const calls = [request?.decision, request?.generation].filter(c => !!c);
      if (
        row?.ceiling !== cap ||
        row.calls.length !== calls.length ||
        calls.some(
          (call, i) =>
            !sameBinding(call, row.calls[i]) ||
            call.ceiling !== row.calls[i].ceiling ||
            call.shellAllowance?.schema !== row.calls[i].shellAllowance?.schema ||
            call.shellAllowance?.follow !== row.calls[i].shellAllowance?.follow
        )
      )
        violations.push(t.id + ' の判定・生成条件が見積もりと一致しません。');
    }
    const ref = brief.tasks.find(item => item.id === t.id);
    const owner = t.instance ?? t.agent;
    if (!ref || ref.instance !== owner || ref.role !== t.role || ref.duty !== t.duty)
      violations.push(t.id + ' の担当が一致しません。');
    if (ref && [...ref.deps, ...(ref.after ?? [])].some(id => !s.done.includes(id) || !s.results[id]))
      violations.push(t.id + ' の前提成果が不足しています');
    if (isAgentTask(t)) {
      const role = t.primaryRole ?? t.role;
      const count = (concurrency.get(role) ?? 0) + 1;
      if (count > limitFor(role, brief)) violations.push(role + ' の同時稼働上限を超えています');
      concurrency.set(role, count);
    }
    if (brief.research?.count && t.id === (s.plan.researchOnly ? 'T5' : 'T1')) {
      const sources = brief.tasks.filter(item => item.role === 'Researcher');
      if (
        brief.research.recipient !== (t.duty ?? t.role) ||
        sources.length !== brief.research.count ||
        sources.some(source => !t.deps.includes(source.id))
      )
        violations.push('調査結果の受け渡し先が一致しません。');
    }
    if (running.has(owner)) violations.push(owner + ' に同時に複数の作業が割り当てられています。');
    running.add(owner);
  }
  const work = jobs.map(({t, cap}) => ({
    task: t.id,
    instance: t.instance ?? t.agent,
    model: t.model,
    effort: t.effort,
    system: t.system,
    ceiling: cap
  }));
  const required = work.reduce((sum, j) => sum + j.ceiling, 0);
  const remaining = remainingWorkBudget(s);
  const searches = jobs.filter(j => j.request?.webSearch).length;
  const stop = violations.length
    ? 'strategy'
    : required > remaining
      ? 'budget'
      : s.searchUsed + searches > s.searchLimit
        ? 'search'
        : null;
  return {strategy: brief.strategy, work, required, remaining, searches, violations, stop};
}

// Sum the underlying jobs, independently of the Manager's totals. The
// current batch needs full reservations. Later batches use their expected
// cost until they are about to start. Optional work must fit at full cost.
export function auditEstimate(
  s: Run,
  estimate: WorkEstimate,
  ready?: Task[],
  buffer = 0,
  continuation?: string
): BudgetAudit {
  const budget = workBudget(s),
    spent = s.cost,
    reserved = s.reserved;
  const rows = new Map<string, Account>();
  const tasks = new Map(s.plan.tasks.map(t => [t.id, t]));
  const assigned = new Map<string, Set<string>>();
  for (const [instance, amount] of Object.entries(s.spending ?? {}))
    rows.set(instance, {instance, spent: amount, expected: 0, ceiling: 0, required: 0});
  const now = ready && new Set(ready.map(t => t.id));
  let expected = 0,
    ceiling = 0,
    required = 0;
  for (const item of estimate.work) {
    const amount = now && !now.has(item.task) ? item.expected : item.ceiling;
    expected += item.expected;
    ceiling += item.ceiling;
    required += amount;
    if (item.model === 'code') continue;
    if (!assigned.has(item.instance)) assigned.set(item.instance, new Set());
    assigned.get(item.instance)!.add(item.task);
    const row = rows.get(item.instance) ?? {instance: item.instance, spent: 0, expected: 0, ceiling: 0, required: 0};
    row.expected += item.expected;
    row.ceiling += item.ceiling;
    row.required += amount;
    rows.set(item.instance, row);
  }
  const remaining = budget - spent - reserved;
  const forecast = spent + reserved + required + buffer;
  const shortfall = Math.max(0, forecast - budget);
  const peak = spent + reserved + ceiling + buffer;
  const quoted = new Set(estimate.work.map(r => r.task));
  const amount = (n: number) => Number.isSafeInteger(n) && n >= 0;
  const valid =
    estimate.role === 'Manager' &&
    expected === estimate.expected &&
    ceiling === estimate.ceiling &&
    [spent, reserved, buffer, ...Object.values(s.spending ?? {})].every(amount) &&
    [...rows.values()].reduce((n, row) => n + row.spent, 0) === spent &&
    quoted.size === estimate.work.length &&
    estimate.work.every(r => {
      const task = tasks.get(r.task);
      if (
        !task ||
        (task.instance ?? task.agent) !== r.instance ||
        task.model !== r.model ||
        task.system !== r.system ||
        task.effort !== r.effort ||
        task.cost !== r.expected ||
        !amount(r.expected) ||
        !amount(r.ceiling) ||
        !Array.isArray(r.calls)
      )
        return false;
      const shell = r.calls.some(c => c.purpose === 'generation' && c.shellAllowance);
      const bindings = task.quality ? [task.models?.decision, generationFor(task, !!shell)].filter(Boolean) : [];
      return (
        r.calls.length === bindings.length &&
        r.calls.every((call, i) => sameBinding(call, bindings[i]) && amount(call.expected) && amount(call.ceiling)) &&
        r.calls.reduce((n, call) => n + call.expected, 0) === r.expected &&
        r.calls.reduce((n, call) => n + call.ceiling, 0) === r.ceiling
      );
    }) &&
    Array.isArray(estimate.allocations) &&
    estimate.allocations.length === assigned.size &&
    new Set(estimate.allocations.map(a => a.instance)).size === assigned.size &&
    estimate.allocations.every(a => {
      const ids = assigned.get(a.instance),
        row = rows.get(a.instance);
      return (
        ids &&
        row &&
        row.expected === a.expected &&
        row.ceiling === a.ceiling &&
        Array.isArray(a.tasks) &&
        a.tasks.length === ids.size &&
        [...ids].every(id => a.tasks.includes(id))
      );
    }) &&
    (!now ||
      ([...now].every(id => quoted.has(id)) &&
        s.plan.tasks.every(t => quoted.has(t.id) === (t.id === continuation || idleTask(s, t)))));
  return {
    role: 'Observer',
    budget,
    spent,
    reserved,
    remaining,
    expected,
    ceiling,
    required,
    buffer,
    forecast,
    peak,
    shortfall,
    accounts: [...rows.values()],
    decision: !valid ? 'invalid' : shortfall ? 'adjust' : peak > budget ? 'watch' : 'approve'
  };
}
