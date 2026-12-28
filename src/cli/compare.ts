import type {Snapshot} from '../contracts/index.ts';
import {initialEstimate} from '../shared/metrics.ts';
import {authoredDocument} from '../shared/report-layout.ts';

// Describe what actually ran, not just the model allocation policy.
// Only metered calls belong here. Pending reservations remain unsettled
// and the audit event IDs retain the link to retries without any prompt text.
export function trialConditions({state: {plan, report}, events}: Snapshot) {
  const {catalog, config, delivery} = plan;
  const start = events.find(e => e.type === 'plan')?.definition;
  const reporter = plan.officers?.find(o => o.role === 'Reporter');
  const execution = plan.local
    ? 'local'
    : delivery.simulation
      ? 'simulation'
      : delivery.previewOnly
        ? 'preview'
        : catalog.live
          ? 'live'
          : 'mock';
  const usage = events
    .filter(e => e.type === 'usage' && e.model !== 'code')
    .map(e => ({
      seq: e.seq,
      rev: e.rev,
      iteration: e.iteration,
      task: e.task ?? null,
      instance: e.instance ?? null,
      purpose: e.purpose ?? null,
      api: e.api ?? null,
      system: e.system ?? null,
      model: e.model ?? null,
      effort: e.effort ?? null
    }));
  return {
    strategy: plan.resolved,
    execution,
    recipe: {
      // Record the opening estimate before any repair or change of assignment.
      initial: start
        ? {
            strategy: start.resolved,
            estimateUSD: initialEstimate(start) / 1e6,
            hasRankingSamples: start.tasks.some(t => t.ranking?.some(c => c.stats?.count))
          }
        : null,
      requestedStrategy: config.strategy,
      suggestedStrategy: plan.suggestedStrategy,
      taxonomyVersion: plan.taxonomyVersion,
      catalogVersion: catalog.version ?? null,
      category: plan.category,
      delivery: delivery.kind,
      reporter: {
        contract: reporter ? (reporter.document ? 'document' : 'checkpoint') : null,
        authored: !!(report && authoredDocument(report))
      },
      topology: plan.formation.topology,
      flow: plan.flow ?? null,
      fault: config.fault,
      decisions: config.decisions,
      allowJoins: config.allowJoins,
      budgetUSD: config.budget / 1e6,
      seconds: config.seconds,
      iterations: config.iterations,
      searches: plan.searches,
      usage
    }
  };
}

interface Trial {
  status: string;
  cost: number;
  toolCost: number;
  unsettled: number;
}

// The total already includes each charged tool call. Keep microdollars
// through aggregation, including the cost of unsuccessful attempts.
export function comparisonCosts(group: Trial[]) {
  const passed = group.filter(r => r.status === 'completed').length;
  const complete = passed > 0 && group.every(r => r.unsettled === 0);
  const perSuccess = (amount: number) => (complete ? amount / (passed * 1e6) : null);
  const total = group.reduce((n, r) => n + r.cost, 0);
  const tools = group.reduce((n, r) => n + r.toolCost, 0);
  return {
    passed,
    costPerSuccess: perSuccess(total),
    inferencePerSuccess: perSuccess(total - tools),
    toolPerSuccess: perSuccess(tools)
  };
}
