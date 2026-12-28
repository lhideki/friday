import {fitVerifier, officerQuotes} from '../agents/officers.ts';
import {quoteReadings} from '../agents/reviewer.ts';
import type {Catalog, Estimate, Observation, OfficerQuote, Projection, Task} from '../contracts/index.ts';
import {taxonomy} from '../fleet/taxonomy.ts';
import {requestsFor} from '../models/request.ts';
import {roleChoices} from '../models/role-selection.ts';
import {assignModels} from '../models/selection.ts';
import {maxBudget, projectBudget, suggestBudget} from './budget.ts';
import type {MissionScope} from './scope.ts';

// Select models twice. First price a feasible plan, then bind each task to the
// amount remaining after already settled planning calls.
export function allocate(
  scope: MissionScope,
  tasks: Task[],
  catalog: Catalog,
  history: Observation[],
  avoid: Record<string, string[]>
) {
  const {options, delivery, supported, local, researchOnly, issues} = scope;
  const {mission, mode, model, timeLimit, budgetMode, limit, attachments, iterations} = scope.settings;
  const {resolved, single, allowJoins} = scope.strategy;
  const {webSearch, perspectives, countAllowed} = scope.research;
  const {work, features} = scope.classification;
  const {planning} = options;
  const assessment = planning?.assessment;
  const decisions = !local && options.decisions !== false && catalog.models.some(m => m.decisions);
  // A manual budget always has a concrete limit. Resolve the time allowance
  // before model selection. Replans pass the originally approved seconds.
  const policy = taxonomy.roles.Observer.budget;
  const adaptive =
    budgetMode === 'manual' &&
    (limit ?? 0) > 0 &&
    iterations === undefined &&
    mode === 'fleet' &&
    supported &&
    !researchOnly &&
    policy.improvementPasses > 0 &&
    policy.manualPatience > 0 &&
    policy.reviews.some(
      role => (!local || (delivery.metric && role === 'Reviewer')) && !features.skipReviews?.includes(role)
    );
  // A mock or local comparison has a finite script. Live repairs run against
  // approved cost and time until verification succeeds or stops progressing.
  const rounds = iterations ?? (catalog.live && !local && supported && !researchOnly ? null : 3);
  const autoSeconds = options.seconds === undefined;
  const seconds = timeLimit;
  const selection = {
    mode,
    single,
    allowJoins,
    preferred: model,
    disableDecisions: !decisions,
    seconds,
    history,
    avoid,
    context: Buffer.byteLength(mission) + 3200
  };
  let budgetEstimate: Estimate | null = null,
    budgetProjection: Projection | null = null;
  const trials =
    adaptive &&
    delivery.dynamic &&
    delivery.metricGoal &&
    policy.reviews.includes('Reviewer') &&
    !features.skipReviews?.includes('Reviewer')
      ? policy.targetTrials
      : 0;
  const share = trials && limit ? Math.floor((limit - (planning?.spent ?? 0)) / trials) : undefined;
  // Prioritize difficult coding only with an explicit goal and enough
  // headroom for another full attempt. Never override a pin or a production auction.
  const assign = (budget: number, preferred: string, reviewTier: string) => {
    const options = {...selection, budget};
    assignModels(tasks, catalog, options);
    if (preferred)
      for (const t of tasks) {
        const tier = t.tool === 'assess' ? reviewTier : preferred;
        if (!tier) continue;
        for (const choice of roleChoices(t, catalog, options, tier)) {
          // Repeated assessments use the same per-trial allowance as officers.
          // Do not lower the planning tier just to reserve a costlier review.
          if (
            share &&
            t.tool === 'assess' &&
            requestsFor(choice, {config: {mission, allowJoins}, catalog, delivery}, undefined, [], attachments)
              .ceiling > share
          )
            continue;
          Object.assign(t, choice);
          break;
        }
      }
    const t = tasks.find(item => item.tool === 'cap.fit' && item.quality);
    if (
      !t ||
      !delivery.metricGoal ||
      !catalog.live ||
      !limit ||
      budgetMode !== 'manual' ||
      mode !== 'fleet' ||
      model ||
      t.auction ||
      iterations !== undefined
    )
      return;
    for (const id of taxonomy.routing['cap.fit']?.targetModels ?? []) {
      if (!t.ranking?.some(row => row.id === id && !row.reasons.length)) continue;
      const candidate = {...t};
      assignModels([candidate], catalog, {...selection, budget, preferred: id});
      if (!candidate.model) continue;
      const cost = requestsFor(
        candidate,
        {config: {mission, allowJoins}, catalog, delivery},
        undefined,
        [],
        attachments
      ).ceiling;
      if (cost * 2 > Math.min(limit, budget) * 0.8) continue;
      Object.assign(t, candidate, {
        ranking: t.ranking,
        excluded: t.ranking
          .filter(r => r.id !== id)
          .map(r => r.id + ' ' + (r.reasons.join('、') || '実装適性の優先順')),
        reason: '数値目標に向けた実装と検証を複数回予約できるため、複雑なコード作成に適したモデルを優先しました。'
      });
      break;
    }
  };
  let officers: OfficerQuote[] = [];
  let preferred = '',
    reviewTier = '';
  if (supported) {
    // Quote the complete team at each eligible tier, including inspection,
    // reporting, planning already paid and the proposed repair allowance.
    const tiers =
      mode === 'fleet' && !model && catalog.live && !local
        ? taxonomy.roleDefaults.models.filter(id => catalog.models.some(m => m.id === id && !m.decisionOnly))
        : [];
    try {
      // Before changing the planning tier or the report contract, price the
      // same number of high-effort reviews at each affordable lower tier.
      const reviews = features.userReview || tasks.some(t => t.tool === 'assess');
      const choices = [...tiers, ''].flatMap((tier, index) =>
        (reviews ? [...tiers.slice(index), ''] : ['']).map(review => ({tier, review}))
      );
      for (const choice of choices) {
        preferred = choice.tier;
        reviewTier = choice.review;
        assign(maxBudget, preferred, reviewTier);
        budgetEstimate = suggestBudget({
          mission,
          features,
          iterations: rounds,
          catalog,
          tasks,
          attachments,
          selection,
          reviewTier,
          delivery
        });
        if (!budgetEstimate) break;
        const shared = mode !== 'fleet' ? tasks.find(t => t.quality)?.model : undefined;
        if (planning) {
          budgetEstimate.planning = planning;
          budgetEstimate.initial += planning.spent;
          if (assessment?.strategy === resolved)
            budgetEstimate.retry = Math.ceil((budgetEstimate.retry * assessment.repairPercent) / 100);
        }
        const allowance = Math.floor((limit ?? maxBudget) / 100) * 100 - budgetEstimate.initial - budgetEstimate.retry;
        const quoteOfficers = (compose: boolean) => {
          if (options.languageRoles !== true || !catalog.live || local) return [];
          const quoted = officerQuotes(
            mission,
            catalog,
            shared || model,
            decisions,
            options.approvedOfficers,
            preferred,
            share,
            compose
          );
          return mode === 'fleet' && !model && !options.approvedOfficers
            ? fitVerifier(mission, catalog, quoted, allowance)
            : quoted;
        };
        officers = quoteOfficers(!share && (attachments.length === 0 || tasks.some(task => task.webSearch)));
        if (officers.length) {
          budgetEstimate.officers = officers;
          budgetEstimate.initial += officers.reduce((n, o) => n + o.ceiling, 0);
        }
        if (officers.length || planning)
          budgetEstimate.recommended = Math.ceil((budgetEstimate.initial + budgetEstimate.retry) / 100) * 100;
        if (reviewTier && budgetEstimate.recommended > (limit ?? maxBudget)) continue;
        // Reporting should not lower the execution fleet's model tier solely
        // to reserve a richer report. If the same tier can fit using the
        // existing checkpoint-based report, quote that instead; preserve any
        // previously approved Reporter contract during replanning.
        if (
          budgetEstimate.recommended > (limit ?? maxBudget) &&
          !options.approvedOfficers &&
          officers.some(o => o.document)
        ) {
          const compact = quoteOfficers(false);
          const oldCost = officers.reduce((n, o) => n + o.ceiling, 0);
          const newCost = compact.reduce((n, o) => n + o.ceiling, 0);
          if (newCost < oldCost) {
            const initial = budgetEstimate.initial - oldCost + newCost;
            const recommended = Math.ceil((initial + budgetEstimate.retry) / 100) * 100;
            if (recommended <= (limit ?? maxBudget)) {
              officers = compact;
              budgetEstimate.officers = compact;
              budgetEstimate.initial = initial;
              budgetEstimate.recommended = recommended;
            }
          }
        }
        if (budgetEstimate.recommended <= (limit ?? maxBudget)) break;
      }
    } catch (error) {
      issues.push(error instanceof Error ? error.message : String(error));
    }
  } else {
    budgetProjection = projectBudget({
      mission,
      work,
      resolved,
      features,
      iterations: rounds,
      catalog,
      selection,
      attachments,
      perspectives: webSearch && countAllowed ? perspectives : []
    });
    if (!budgetProjection) issues.push('概算に必要なモデル候補がありません');
  }
  // Once a cap has been displayed and submitted it wins, including on replan.
  quoteReadings(scope, catalog, tasks, officers, budgetEstimate);
  if (budgetEstimate) budgetEstimate.role = 'Manager';
  if (budgetProjection) budgetProjection.role = 'Manager';
  const recommended = (budgetEstimate ?? budgetProjection)?.recommended;
  const budget = limit ?? Math.min(recommended ?? 0, maxBudget);
  if ((recommended ?? 0) > maxBudget && limit === undefined) issues.push('推奨予算が設定上限を超えます');
  const available = Math.max(0, budget - (planning?.spent ?? 0));
  if (supported) assign(available, preferred, reviewTier);
  const estimate = tasks.reduce((s, t) => s + t.cost, 0);

  return {
    decisions,
    adaptive,
    rounds,
    autoSeconds,
    seconds,
    officers,
    budgetEstimate,
    budgetProjection,
    budget,
    estimate
  };
}
