import {nextOpportunity, unmet} from '../agents/improvements.ts';
import type {
  Attachment,
  BudgetAudit,
  Checkpoint,
  Improvement,
  ImprovementResult,
  Plan,
  Review,
  Run,
  Task
} from '../contracts/index.ts';
import type {Runtime} from './runtime.ts';
import {hasLegacyAssignment} from '../fleet/taxonomy.ts';
import {money} from '../shared/metrics.ts';
import {qualityRatings} from '../tools/verification/experience.ts';
import type {OptionalFunding} from './funding.ts';
import {fundOptional, intervene, recordReassignment} from './funding.ts';
import {reviewJoin} from './participation.ts';

interface Offer extends Partial<OptionalFunding> {
  plan?: Plan;
  done?: string[];
  feedback?: string[];
  task?: Task;
  review?: Review;
  targets?: string[];
}
interface Selection {
  proposal: Improvement;
  offer: Offer;
  previous?: BudgetAudit;
}

const scores = (state: Checkpoint) => Object.fromEntries(qualityRatings(state).map(f => [f.aspect, f.score]));

// Rejections restore the baseline, but their artifact IDs are never reused.
export const nextIteration = (s: Run) => Math.max(s.iteration, s.qualityHistory?.at(-1)?.iteration ?? 0) + 1;

// Keep the verified version until a new candidate passes the same checks.
// The checkpoint deliberately excludes costs, clocks, reservations and usage.
function checkpoint(s: Run): Checkpoint {
  const {
    plan,
    done,
    iteration,
    results,
    reports,
    userChecks,
    batches,
    feedback,
    reportSources,
    observation,
    briefing,
    briefEvent,
    declinedRoles,
    deferredReviews
  } = s;
  return structuredClone({
    plan,
    done,
    iteration,
    results,
    reports,
    userChecks,
    batches,
    feedback,
    reportSources,
    observation,
    briefing,
    briefEvent,
    declinedRoles,
    deferredReviews
  });
}

function quote(runtime: Runtime, s: Run, proposal: Improvement, attachments: Attachment[]): Offer {
  const spec = JSON.parse(runtime.textFiles(s.id, s.rev, s.iteration)['spec.json']);
  if (proposal.role !== undefined) {
    const stage = {
      ...s,
      done: s.done.filter(id => !['T4', 'T5'].includes(id)),
      iteration: nextIteration(s),
      feedback: []
    };
    const request = {
      role: proposal.role,
      reason: proposal.reason,
      from: ['observer'],
      afterPass: true,
      proactive: true
    };
    const {next, review, task} = reviewJoin(
      stage,
      request,
      spec,
      attachments,
      runtime.observations.history(s.plan.catalog)
    );
    return {
      plan: next,
      done: stage.done,
      feedback: [],
      manager: review.manager,
      audit: review.audit,
      task,
      review,
      targets: review.participants?.map(p => p.id)
    };
  }
  const plan = structuredClone(s.plan);
  plan.improvements = [...new Set([...(plan.improvements ?? []), ...proposal.actions])];
  const affected = new Set(proposal.targets);
  for (const t of plan.tasks) {
    // Reuse independent acceptance criteria when refining the file.
    if (plan.delivery.kind === 'artifact' && t.id === 'T3' && proposal.targets[0] === 'T2') continue;
    if (t.deps.some(id => affected.has(id))) affected.add(t.id);
  }
  const pending = plan.tasks.filter(t => affected.has(t.id));
  if (pending.some(t => t.webSearch)) return {};
  for (const t of pending)
    if (t.quality) {
      t.refinement = true;
      if (!proposal.analysis && !proposal.content && proposal.targets.includes(t.id)) t.adjustments = proposal.actions;
    }
  if (plan.catalog.live && plan.delivery.format === 'file' && !s.artifactFacts) return {};
  const done = s.done.filter(id => !affected.has(id));
  const feedback = [proposal.reason];
  const stage = {...s, plan, done, feedback};
  try {
    return {
      ...fundOptional(runtime, stage, pending, attachments, spec),
      plan,
      done,
      feedback,
      targets: proposal.targets
    };
  } catch {
    return {};
  }
}

// Price related changes together when separate passes would be too costly.
// Keep exclusions local to this decision: a quote is not a paid attempt.
function priceGroup(
  runtime: Runtime,
  s: Run,
  attachments: Attachment[],
  proposal: Improvement,
  skipped: Set<string>
): Selection {
  const offer = quote(runtime, s, proposal, attachments);
  if (
    proposal.actions &&
    offer.manager &&
    (offer.audit?.decision === 'adjust' ||
      (offer.audit?.decision === 'approve' && offer.manager.ceiling * 2 + offer.audit.buffer > offer.audit.remaining))
  ) {
    const group = nextOpportunity(s, true, Infinity, skipped);
    const size = group && 'actions' in group ? (group.actions?.length ?? 0) : 0;
    for (let n = size; n >= 1; n--) {
      if (n === proposal.actions!.length) {
        if (offer.audit.decision === 'approve') break;
        continue;
      }
      const combined = nextOpportunity(s, true, n, skipped);
      if (!combined || 'stop' in combined) break;
      const bundle = quote(runtime, s, combined, attachments);
      if (['approve', 'invalid'].includes(bundle.audit?.decision ?? '')) return {proposal: combined, offer: bundle};
    }
  }
  return {proposal, offer};
}

function selectOffer(runtime: Runtime, s: Run, attachments: Attachment[], proposal: Improvement): Selection {
  const skipped = new Set<string>();
  const first = priceGroup(runtime, s, attachments, proposal, skipped);
  let choice = first;
  while (choice.offer.audit?.decision === 'adjust') {
    skipped.add(choice.proposal.role ?? choice.proposal.actions[0]);
    const next = nextOpportunity(s, false, Infinity, skipped);
    if (!next || 'stop' in next) break;
    choice = priceGroup(runtime, s, attachments, next, skipped);
    if (choice.offer.audit?.decision === 'approve') return {...choice, previous: first.offer.audit};
    if (choice.offer.audit?.decision === 'invalid') return choice;
  }
  return first;
}

export function startRefinement(runtime: Runtime, s: Run, attachments: Attachment[]) {
  const candidate = nextOpportunity(s);
  if (!candidate) {
    const ratings = qualityRatings(s);
    const facts = s.reports.find(r => r.coverage)?.coverage?.items;
    if (!s.qualityStop && facts?.length && s.qualityHistory?.some(h => h.proposal.content)) {
      const missing = facts.filter(item => !item.present).length;
      s.qualityStop = missing
        ? '原資料と設計で共通する数値・指定語のうち ' +
          missing +
          ' 件が未反映です。別案の検証を終え、合格済みの版を維持します。'
        : '原資料と設計で共通する数値・指定語 ' + facts.length + ' 件がすべて回答に含まれています。';
    }
    if (!s.qualityStop && ratings.length && s.qualityHistory?.length) {
      const target = s.briefing!.budgetPolicy.improvementTarget;
      s.qualityStop = ratings.every(r => !r.suggested && r.score >= target)
        ? '模擬評価の ' + ratings.length + ' 項目がすべて目標に達したため、改善を終了しました。'
        : '現時点で効果を再検査できる追加の改善がないため、合格済みの版を採用します。';
    }
    return false;
  }
  if ('stop' in candidate && candidate.stop !== undefined) {
    s.qualityStop = candidate.stop;
    return false;
  }
  if (hasLegacyAssignment(s.plan)) {
    s.qualityStop = '現在の生成候補にないモデルを使ったため、追加の改善を見送りました。';
    return false;
  }
  const {proposal, offer, previous} = selectOffer(runtime, s, attachments, candidate);
  const {plan, manager, audit, review, task, targets, done, feedback} = offer;
  const phase = 'enhancement';
  if (manager)
    runtime.record(
      s,
      'manager_estimate',
      '追加評価・改善から統合と再検査までの予約額は ' + money(manager.ceiling) + ' です。',
      {agent: manager.owner, role: manager.role, estimate: manager, phase}
    );
  const timeLeft = s.plan.config.seconds * 1000 - s.ms - (s.clock ? Date.now() - s.clock : 0);
  const tooLate = timeLeft <= (s.lastVerificationMs ?? 0);
  if (!plan || !manager || !done || !feedback || audit?.decision !== 'approve' || tooLate) {
    s.qualityStop = tooLate
      ? '前回の検査に要した時間を確保できないため、合格済みの版を採用します。'
      : audit?.shortfall
        ? '再検査と報告を含む予約額 ' +
          money(audit.required + audit.buffer) +
          ' が残予算 ' +
          money(audit.remaining) +
          ' を超えるため、合格済みの版を採用します。'
        : (review?.reason ?? '改善費用を確認できないため、合格済みの版を採用します。');
    runtime.record(s, 'quality_skipped', s.qualityStop, {agent: 'observer', budgetAudit: audit, proposal, phase});
    return false;
  }
  if (previous)
    intervene(
      runtime,
      s,
      'alternative',
      previous,
      audit,
      '優先する改善の費用が残額を超えるため、再検査まで予算に収まる別案を選びました。' + proposal.reason,
      {phase}
    );
  runtime.advise(s, {reports: s.reports, userChecks: s.userChecks, work: manager.work, enhancement: proposal.reason});
  s.refinement = {proposal, baseline: checkpoint(s), start: s.seq + 1, spent: s.cost, ceiling: manager.ceiling};
  s.iteration = nextIteration(s);
  s.plan = plan;
  s.feedback = feedback;
  s.done = done;
  s.userChecks = [];
  s.reports = [];
  for (const change of offer.changes ?? []) {
    const {task, previous, saving, before, after} = change;
    recordReassignment(runtime, s, change);
    intervene(
      runtime,
      s,
      'reassign',
      before,
      after,
      '追加改善のため ' + task.id + ' の予約額を ' + money(saving) + ' 減らしました。',
      {phase, task: task.id, previous, model: task.model, saving}
    );
  }
  const affected = manager.work.map(w => w.task);
  if (review && task) {
    s.deferredReviews = s.deferredReviews?.filter(r => r.role !== proposal.role);
    s.declinedRoles = s.declinedRoles?.filter(role => role !== proposal.role);
    runtime.record(s, 'role_joined', proposal.reason, {
      agent: 'observer',
      review,
      task: task.id,
      instance: task.instance,
      model: task.model,
      system: task.system,
      effort: task.effort,
      definition: s.plan,
      brief: s.briefEvent
    });
    runtime.brief(s);
  }
  runtime.record(s, 'retry', proposal.reason, {
    agent: 'observer',
    targets,
    affected,
    phase,
    budgetAudit: audit,
    recommendation: 'enhance',
    proposal,
    ...(!review ? {definition: s.plan} : {})
  });
  return true;
}

export function finishRefinement(
  runtime: Runtime,
  s: Run,
  invalid: boolean | string[] | undefined,
  interruption?: string
) {
  if (!s.refinement) return false;
  const {baseline, proposal, spent, ceiling, start} = s.refinement;
  const before = scores(baseline),
    after = scores(s);
  const complete = !invalid && s.reports.length > 0 && !unmet(s.reports, s.userChecks).length;
  const original = baseline.reports.find(c => c.coverage)?.coverage;
  const updated = s.reports.find(c => c.coverage)?.coverage;
  const preserved =
    !original ||
    (updated &&
      original.items.length === updated.items.length &&
      updated.unsupported <= original.unsupported &&
      original.items.every(
        (item, i) => item.point === updated.items[i].point && (!item.present || updated.items[i].present)
      ));
  const recovered =
    original &&
    updated &&
    preserved &&
    !updated.unsupported &&
    original.items.some(
      (item, i) => !item.present && updated.items[i].present && proposal.actions?.includes('point' + item.point)
    );
  const improved =
    proposal.role ||
    (proposal.content
      ? recovered
      : proposal.actions?.every(action =>
          proposal.analysis
            ? !baseline.reports.some(c => c.insight === action) && s.reports.some(c => c.insight === action && c.ok)
            : qualityRatings(baseline).some(f => f.action === action && after[f.aspect] > f.score)
        ));
  const gained =
    improved &&
    preserved &&
    Object.keys(before).every(key => after[key] >= before[key]) &&
    [baseline.reports, baseline.userChecks].every((checks, i) =>
      checks.every(check =>
        (i ? s.userChecks : s.reports).some(c => c.target === check.target && c.name === check.name)
      )
    );
  const accepted = Boolean(complete && gained);
  // A newly admitted review can reveal a real defect in the *original*
  // artifact. In that case keep the finding and use the normal repair path.
  const repair = proposal.role && !invalid && !complete;
  const outcome = accepted
    ? proposal.role
      ? proposal.role + ' の追加評価を完了しました。'
      : proposal.content
        ? '元の要点を維持し、数値・指定語の反映を ' +
          original!.items.filter(r => r.present).length +
          ' 件から ' +
          updated!.items.filter(r => r.present).length +
          ' 件に改善しました。'
        : proposal.analysis
          ? '追加の集計 ' + proposal.actions!.length + ' 件を検算し、所見とともにレポートに反映しました。'
          : '再検査に合格し、' +
            (s.plan.delivery.format === 'text' ? '読みやすさ' : '使いやすさ') +
            'が向上した版を採用しました。'
    : repair
      ? '追加評価で未達項目が見つかりました。'
      : (interruption ??
          (complete ? '改善を確認できませんでした。' : '改善後の検査または応答形式に問題がありました。')) +
        '合格済みの版を維持します。';
  const entry: ImprovementResult = {
    iteration: s.iteration,
    source: s.seq + 1,
    proposal,
    accepted,
    before,
    after,
    ceiling,
    cost: s.cost - spent,
    outcome
  };
  const preview = baseline.reportSources?.preview;
  if (
    accepted &&
    proposal.actions &&
    preview?.mobile &&
    preview.rev === s.rev &&
    preview.iteration === baseline.iteration
  )
    entry.mobileBefore = baseline.iteration;
  (s.qualityHistory ??= []).push(entry);
  delete s.refinement;
  for (const task of s.plan.tasks) {
    delete task.refinement;
    delete task.adjustments;
  }
  const restore = !accepted && !repair;
  if (restore) {
    const interventions = s.reportSources?.interventions ?? [];
    Object.assign(s, baseline);
    if (s.reportSources) s.reportSources.interventions = interventions;
    // Only a valid, fully settled comparison permits another experiment.
    // A malformed response, failed check or interruption always ends it.
    if (complete && !interruption && !s.reserved && s.plan.config.adaptive) {
      const misses = s.qualityHistory.length - 1 - s.qualityHistory.findLastIndex(h => h.accepted);
      if (misses >= s.briefing!.budgetPolicy.manualPatience)
        s.qualityStop = misses + ' 回続けて改善を確認できなかったため、合格済みの版を採用します。';
    } else s.qualityStop = outcome;
  }
  runtime.record(s, 'quality_result', outcome + ' 追加費用 ' + money(entry.cost), {
    agent: 'observer',
    quality: entry,
    ...(restore ? {definition: s.plan, discardAfter: start - 1} : {})
  });
  return restore;
}
