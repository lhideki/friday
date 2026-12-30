import {operationCheck} from './local-operations.ts';
import {auditEstimate} from '../agents/audit.ts';
import {unmet} from '../agents/improvements.ts';
import {estimateWork} from '../agents/manager.ts';
import {consultOfficer, officerReserve} from '../agents/officers.ts';
import type {Attachment, Check, Run, Task} from '../contracts/index.ts';
import {hasLegacyAssignment, rolePolicy} from '../fleet/taxonomy.ts';
import {assignModels} from '../models/selection.ts';
import {roleChoices} from '../models/role-selection.ts';
import {limitOutputEffort} from '../models/agent-models.ts';
import {fundOptional, intervene, recordReassignment, type OptionalFunding} from './funding.ts';
import {repairSupport} from './participation.ts';
import {reviewDelivery} from './final-review.ts';
import {finishRefinement, nextIteration, startRefinement} from './refinement.ts';
import type {Runtime} from './runtime.ts';

// Quote a replacement without changing the recorded assignment. Never
// substitute a user-selected model or automatically repeat a web search.
function alternatives(runtime: Runtime, s: Run, targets: string[], invalid: string[] | undefined, keepModel = false) {
  const {config, catalog} = s.plan;
  const canSwitch = !keepModel && catalog.live && !config.model && config.mode === 'fleet';
  const failed = s.plan.tasks.filter(t => targets.includes(t.id) && t.quality && !t.webSearch);
  const history = runtime.observations.history(catalog);
  const replacements = [];
  const priorities = new Map<string, Iterable<Task>>();
  for (const task of failed) {
    const next = {...task};
    const options = {
      mode: 'fleet',
      budget: config.budget,
      seconds: config.seconds,
      history,
      context: Buffer.byteLength(config.mission) + 3200,
      disableDecisions: !task.models?.decision,
      repairFrom: invalid ? undefined : {[task.id]: task}
    };
    if (canSwitch && task.model) {
      const avoid = {[task.id]: [...(s.avoid[task.id] ?? []), task.model]};
      const selection = {...options, avoid};
      assignModels([next], catalog, selection);
      if (next.model) {
        const choices = [...roleChoices(next, catalog, selection)];
        // After a verification failure, try the other qualified leads first.
        // Before lowering effort, recheck the current lead without excluding
        // it for this attempt. The same repair and report budget applies.
        const policy = rolePolicy(catalog, task.role, task.cap);
        if (
          !invalid &&
          policy?.models.includes(task.model) &&
          task.effort === policy.effort &&
          next.effort !== task.effort
        ) {
          const same = {...task};
          assignModels([same], catalog, {...options, avoid: s.avoid});
          if (same.ranking?.some(row => row.id === task.model && !row.reasons.length)) choices.push(task);
        }
        priorities.set(task.id, choices);
      }
    }
    // With automatic repairs, a settled schema mismatch may also be
    // corrected by the same model. Keep pins and search limits intact.
    if (!canSwitch || !next.model) {
      if (invalid && config.iterations !== null) continue;
      if (invalid) {
        replacements.push({...task});
        continue;
      }
      assignModels([next], catalog, {...options, preferred: task.model ?? undefined});
      next.reason = task.reason;
    }
    if (next.model && (next.model !== task.model || next.effort !== task.effort)) replacements.push(next);
  }
  return {replacements, priorities};
}

// A repair is only worthwhile if we can also integrate and verify it.
// Include all downstream work, even when it runs in a later batch.
export async function evaluate(
  runtime: Runtime,
  s: Run,
  attachments: Attachment[],
  invalid?: string[],
  designIssues?: Check[],
  atLimit: string[] = [],
  corrections: Record<string, string | undefined> = {}
) {
  if (s.refinement && finishRefinement(runtime, s, invalid)) invalid = undefined;
  if (!invalid && !designIssues && !runtime.confirmVerification(s)) return;
  const phase = invalid ? 'format' : 'verification';
  const reports =
    designIssues ??
    (invalid
      ? invalid.map(target => ({
          target,
          ok: false,
          name: s.plan.tasks.some(t => t.id === target && t.webSearch)
            ? 'Web 検索の完了・回数・出典を確認できません。自動で再検索しません。'
            : target + ' · ' + (corrections[target] ?? '応答形式の不一致')
        }))
      : s.reports);
  const userChecks = invalid || designIssues ? [] : (s.userChecks ?? []);
  const failed = unmet(reports, userChecks);
  if (!invalid && !designIssues && reports.length && s.plan.officers) {
    await consultOfficer(runtime, s, 'Verifier');
    if (s.status !== 'running') return;
    await consultOfficer(runtime, s, 'Observer');
    if (s.status !== 'running') return;
  }
  const local = operationCheck(s);
  if (local && !local.ok && ((!invalid && !designIssues) || s.localOperations?.receipt)) {
    const advice = runtime.advise(s, {
      phase,
      reports: reports.some(r => r.name === local.name) ? reports : [...reports, local],
      userChecks,
      work: [],
      stop: 'operations'
    });
    s.status = 'failed';
    runtime.record(s, 'error', advice.text);
    return;
  }
  if (
    !local &&
    !s.finalReview &&
    !invalid &&
    reports.length &&
    !failed.length &&
    startRefinement(runtime, s, attachments)
  )
    return;
  let finding: Check | undefined;
  if (s.plan.config.finalReview && !invalid && !designIssues && reports.length && !failed.length) {
    if (s.pending.length) return;
    finding = await reviewDelivery(runtime, s);
    if (s.status !== 'running') return;
    if (finding) failed.push(finding);
    else if (!s.officerNotes?.Reporter?.document) return; // Report-only correction is queued.
  }
  const targets = [...new Set(failed.map(f => f.target).filter((id): id is string => !!id))];
  const feedback = failed.map(f => f.name);
  if (s.plan.config.iterations === null && failed.length) {
    if (invalid) {
      if (s.repairProgress?.rev === s.rev) feedback.push(...(s.repairProgress.findings ?? []));
    } else {
      const progress = s.repairProgress?.rev === s.rev && s.repairProgress.verification;
      if (progress && s.plan.delivery.kind === 'artifact') {
        const passed = reports.filter(r => r.ok).length;
        feedback.push(
          '前回の合格 ' +
            passed +
            ' 件を維持し、失敗した手順の直前の状態、要素 ID、操作名、入力名を仕様と照合してください。'
        );
        if (progress.stalled)
          feedback.push(
            '同じ修正を繰り返さず、初期状態から順に操作を追い、別の実装方法で未達の原因を解消してください。'
          );
      }
    }
  }
  const pending = new Set(targets);
  if (targets.length) {
    for (const t of s.plan.tasks) {
      // The owner quotes any new candidates after evaluating its baseline.
      if (t.parallelFor) continue;
      if (!s.done.includes(t.id) || t.deps.some(d => pending.has(d))) pending.add(t.id);
    }
  }
  const retry = s.plan.tasks.filter(t => pending.has(t.id));
  if (hasLegacyAssignment({catalog: s.plan.catalog, tasks: retry})) {
    runtime.advise(s, {phase, reports, userChecks, work: [], stop: 'unavailable'});
    s.status = 'failed';
    runtime.record(
      s,
      'error',
      '現在の生成候補にないモデルを使った作業のため、自動で再試行できません。新しい実行でモデルを選択してください。'
    );
    return;
  }
  const replacementsFor = (keepModel = false) => {
    const candidates = alternatives(runtime, s, targets, invalid, keepModel);
    for (const task of candidates.replacements)
      if (atLimit.includes(task.id)) {
        task.models = {...task.models};
        limitOutputEffort(task, s.plan.catalog);
      }
    return candidates;
  };
  const candidates = replacementsFor();
  let replacements = candidates.replacements;
  const specFile = retry.length && runtime.textFiles(s.id, s.rev, s.iteration)['spec.json'];
  const spec = specFile ? JSON.parse(specFile) : undefined;
  const quote = (changes = replacements, buffer = s.plan.config.finalReview ? officerReserve(s) : 0) => {
    const tasks = retry.map(t => changes.find(item => item.id === t.id) ?? t);
    const manager = estimateWork(s, s.plan, tasks, attachments, spec, feedback);
    const audit = auditEstimate({...s, plan: {...s.plan, tasks}, done: []}, manager, tasks, buffer);
    return {manager, audit};
  };
  // Preserve the approved assessment and report. Keep output-limit repairs
  // on their compact path even when a more expensive model is available.
  for (const [id, choices] of candidates.priorities) {
    const index = replacements.findIndex(t => t.id === id);
    if (index < 0 || atLimit.includes(id)) continue;
    for (const choice of choices) {
      if (choice.model === replacements[index].model) break;
      const proposal = replacements.with(index, choice);
      if (quote(proposal, officerReserve(s)).audit.decision !== 'approve') continue;
      replacements = proposal;
      break;
    }
  }
  let {manager, audit} = quote();
  const first = audit;
  if ((!invalid || s.plan.config.iterations === null) && replacements.length && audit.decision === 'adjust') {
    replacements = replacementsFor(true).replacements;
    ({manager, audit} = quote());
  }
  // Retry the whole path on a copy, including reviewers and integration.
  // Commit only after the Observer approves every ceiling and the repair.
  let savings: OptionalFunding['changes'];
  if (!invalid && s.plan.config.adaptive && audit.decision === 'adjust' && !retry.some(t => t.webSearch)) {
    const tasks = s.plan.tasks.map(t => ({...(replacements.find(r => r.id === t.id) ?? t)}));
    const stage = {...s, plan: {...s.plan, tasks}, feedback, done: s.done.filter(id => !pending.has(id))};
    const offer = fundOptional(
      runtime,
      stage,
      tasks.filter(t => pending.has(t.id)),
      attachments,
      spec,
      {repair: true}
    );
    if (offer.changes) {
      ({manager, audit, changes: savings} = offer);
      replacements = replacements.filter(t => !offer.changes!.some(c => c.task.id === t.id));
      replacements.push(...offer.changes.map(c => c.task));
    }
  }
  // Only enrich an existing budget stop. No new gate for repairs that
  // were affordable when optional final review was declined.
  if (audit.decision === 'adjust' && audit.buffer < officerReserve(s))
    ({manager, audit} = quote(replacements, officerReserve(s)));
  const work = manager.work.map((job, i) => ({...job, previousEffort: retry[i].effort}));
  if (work.length)
    runtime.record(s, 'manager_estimate', '修正から統合・再検証までの予算を見積もりました。', {
      agent: manager.owner,
      role: manager.role,
      estimate: manager,
      phase: 'repair'
    });
  const unavailable =
    targets.some(id => !retry.some(t => t.id === id && t.quality && !t.webSearch)) ||
    (invalid && replacements.length !== targets.length);
  const invalidQuote = work.length && audit.decision === 'invalid';
  if (
    work.length &&
    !unavailable &&
    (s.plan.config.iterations === null ||
      s.iteration < s.plan.config.iterations ||
      (s.plan.config.adaptive && !invalid))
  ) {
    if (invalidQuote || audit.shortfall)
      intervene(
        runtime,
        s,
        'stop',
        audit,
        null,
        invalidQuote
          ? '修正費用の内訳を確認できないため、修正を保留します。'
          : '修正から再検証までの費用が残予算を超えるため、追加の呼び出しを停止します。',
        {phase: 'repair'}
      );
    else if (first.shortfall && !savings)
      intervene(
        runtime,
        s,
        'reassign',
        first,
        audit,
        'モデル変更後の費用が残予算を超えるため、現在のモデルで修正します。',
        {phase: 'repair'}
      );
  }
  const advice = runtime.advise(
    s,
    {
      phase,
      reports,
      userChecks,
      work,
      finding,
      buffer: work.length && (s.plan.config.finalReview || audit.decision === 'adjust') ? audit.buffer : 0,
      stop: invalidQuote
        ? 'strategy'
        : unavailable
          ? 'unavailable'
          : s.plan.config.finalReview && audit.shortfall
            ? 'budget'
            : s.finalReview?.correction && failed.length
              ? 'stalled'
              : undefined
    },
    audit
  );
  if (advice.decision === 'complete') {
    if (s.plan.config.finalReview) {
      if (
        s.finalReview?.answer?.verdict !== 'clear' ||
        s.finalReview.report?.verdict !== 'clear' ||
        !s.officerNotes?.Reporter?.document
      ) {
        s.status = 'failed';
        runtime.record(s, 'error', '最終査読が完了していないため確定しません。');
        return;
      }
    } else if (s.plan.officers) {
      await consultOfficer(runtime, s, 'Reporter');
      if (s.status !== 'running') return;
    }
    // Officers may have run asynchronously since the first check.
    if (s.plan.officers && !runtime.confirmVerification(s)) return;
    s.status = 'completed';
    const goal = s.reports.find(r => r.ok && r.objective)?.objective;
    runtime.record(
      s,
      'complete',
      goal
        ? '成果物を検証しました。性能目標は' + (goal.achieved ? '達成' : '未達') + 'です。'
        : s.plan.delivery?.simulation
          ? '模擬実行の検査が完了しました。アプリは生成していません。'
          : '記録した検査に合格し、成果物を確定しました。'
    );
    return;
  }
  if (advice.decision === 'stop') {
    s.status = ['iterations', 'budget'].includes(advice.stop ?? '') ? 'limit' : 'failed';
    runtime.record(s, s.status === 'limit' ? 'limit' : 'error', advice.text);
    return;
  }
  if (finding && s.finalReview) {
    s.finalReview.correction = s.finalReview.answer;
    delete s.finalReview.answer;
  }
  s.feedback = feedback;
  if (!invalid && s.repairProgress) s.repairProgress.findings = failed.map(f => f.name);
  s.done = s.done.filter(id => !pending.has(id));
  s.iteration = finding ? nextIteration(s) : s.iteration + 1;
  for (const replacement of replacements) {
    const task = s.plan.tasks.find(t => t.id === replacement.id);
    if (!task) throw Error('再割り当てできる作業が見つかりません。');
    const {model: previous, effort: previousEffort} = task;
    Object.assign(task, replacement);
    s.plan.estimate = s.plan.tasks.reduce((sum, t) => sum + t.cost, 0);
    const change = savings?.find(c => c.task.id === task.id);
    if (change) {
      if (previous && targets.includes(task.id)) (s.avoid[task.id] ??= []).push(previous);
      recordReassignment(runtime, s, {task, previous, previousEffort});
      intervene(
        runtime,
        s,
        'reassign',
        change.before,
        change.after,
        '修正と再検証を予算内で行うため、' + task.id + ' の予約額を抑えました。',
        {phase: 'repair', task: task.id, previous, model: task.model, saving: change.saving}
      );
      continue;
    }
    const meta = {
      task: task.id,
      agent: task.agent,
      instance: task.instance,
      model: task.model,
      system: task.system,
      effort: task.effort,
      previousEffort,
      effortReason: task.effortReason
    };
    if (previous !== task.model) {
      if (previous) (s.avoid[task.id] ??= []).push(previous);
      runtime.record(s, 'model_change', task.id + ' の不合格により ' + previous + ' → ' + task.model, {
        ...meta,
        previous,
        definition: s.plan
      });
    }
    if (previousEffort !== task.effort) {
      const issues = failed.filter(r => r.target === task.id).map(r => r.name);
      runtime.record(
        s,
        'effort_change',
        task.instance +
          ' · ' +
          task.id +
          ' · effort ' +
          (previousEffort ?? '既定') +
          ' → ' +
          (task.effort ?? '既定') +
          ' · ' +
          issues.join('、'),
        {...meta, issues, definition: s.plan}
      );
    }
  }
  if (!invalid && !finding) repairSupport(s, advice);
  runtime.record(s, 'retry', feedback.join(' / ') + ' → ' + targets.join(',') + ' に差し戻しました。', {
    targets,
    affected: [...pending],
    recommendation: advice.decision
  });
}
