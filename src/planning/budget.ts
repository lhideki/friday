import {researchTasks} from '../tools/web-search.ts';
import {noteBytes, supportTasks, userReviewReason} from '../agents/support.ts';
import type {
  Attachment,
  Catalog,
  Delivery,
  Estimate,
  Features,
  Projection,
  Selection,
  Task
} from '../contracts/index.ts';
import {reviewSize} from '../fleet/scaling.ts';
import {taxonomy} from '../fleet/taxonomy.ts';
import {requestsFor} from '../models/request.ts';
import {assignModels} from '../models/selection.ts';
import {inputRequirements} from './attachments.ts';
import {createTask} from './task.ts';

type BudgetInput = {
  mission: string;
  features: Features;
  iterations: number | null;
  catalog: Catalog;
  selection: Omit<Selection, 'budget'>;
  attachments: Attachment[];
};

export const maxBudget = 10_000_000;
const roundUp = (amount: number) => Math.ceil(amount / 100) * 100;

// All amounts are integer microdollars. Budgeting is local: use the same
// request envelopes as the scheduler, including the full handoff allowance.
export function suggestBudget({
  mission,
  features,
  iterations,
  catalog,
  tasks,
  attachments,
  selection,
  reviewTier,
  delivery
}: BudgetInput & {tasks: Task[]; delivery: Delivery; reviewTier?: string}): Estimate | null {
  if (!tasks.length || tasks.some(t => !t.model)) return null;
  const plan = {config: {mission, allowJoins: selection.allowJoins}, catalog, delivery};
  const amounts: Estimate['amounts'] = {},
    calls: Estimate['calls'] = {};
  for (const t of tasks.filter(t => t.quality)) {
    const quote = requestsFor(t, plan, undefined, [], attachments);
    amounts[t.id] = quote.ceiling;
    calls[t.id] = quote.items;
  }
  let initial = Object.values(amounts).reduce((a, b) => a + b, 0);
  if (delivery?.goals)
    return {
      scope: delivery.dynamic
        ? '処理の生成と検証・考察'
        : delivery.assisted
          ? 'ローカル計算と結果の考察'
          : initial
            ? 'ローカル計算と Web 調査'
            : 'ローカル計算',
      changes: 0,
      initial,
      retry: 0,
      amounts,
      calls,
      recommended: roundUp(initial)
    };
  if (!amounts.T1 && !tasks.some(t => t.id === 'T1'))
    return {scope: 'Web 調査', changes: 0, initial, retry: 0, amounts, calls, recommended: roundUp(initial)};
  // Estimate one round of repair and integration. Extra requirements increase
  // the reserve, never the permitted number of iterations.
  const changes = features.operations?.length ?? 0;
  const scope = delivery?.name ?? '標準作成';
  const repair = features.compact ? Math.min(amounts.T2, amounts.T3) : Math.max(amounts.T2, amounts.T3);
  const base = repair + amounts.T4;
  let retry = iterations !== 1 ? Math.ceil(base * (1 + Math.min(changes, 2) * 0.25)) : 0;
  let userReview;
  if (features.userReview && !selection.single && selection.allowJoins !== false) {
    const count = reviewSize(mission, features);
    const preferred = selection.mode === 'uniform' ? tasks[0].model : selection.preferred;
    const users = supportTasks({role: 'UserReviewer', reason: userReviewReason}, count, catalog, {
      ...selection,
      preferred: preferred ?? undefined,
      reviewTier,
      budget: maxBudget,
      workflow: tasks.find(t => t.id === 'T1')?.workflow
    });
    if (users.length && users.every(t => t.model)) {
      const merge = {...tasks.find(t => t.id === 'T4')!, supportLimit: count * noteBytes};
      const extra = catalog.live ? requestsFor(merge, plan, undefined, []).ceiling - amounts.T4 : 0;
      const quotes = users.map(t => requestsFor(t, plan, undefined, []));
      const amount = quotes.reduce((sum, q) => sum + q.ceiling, extra);
      const decisions = quotes.flatMap(q => q.items.filter(c => c.purpose === 'decision'));
      const model = users.every(t => t.model === users[0].model) ? users[0].model : undefined;
      userReview = {
        count,
        amount,
        estimate: users.reduce((sum, t) => sum + t.cost, 0),
        decisions,
        ...(model ? {model} : {})
      };
      initial += amount;
      if (iterations !== 1) retry += amount;
    }
  }
  const recommended = roundUp(initial + retry);
  return {scope, changes, initial, retry, amounts, calls, recommended, userReview};
}

// A design-only mission has no executable request envelopes. Price a reference
// workload separately so projected work cannot be scheduled or reserved.
export function projectBudget({
  mission,
  work,
  resolved,
  features,
  iterations,
  catalog,
  selection,
  attachments,
  perspectives = []
}: BudgetInput & {work: string; resolved: string; perspectives?: string[]}): Projection | null {
  const roles = ['design', work];
  if (['swarm', 'federated'].includes(resolved)) roles.push(resolved);
  else if (!['hierarchical', 'single'].includes(resolved)) roles.push('coordinate');
  roles.push('merge');
  const size = Math.ceil(Buffer.byteLength(mission) / 2);
  const jobs = roles.map(id => {
    const profile = taxonomy.planning[id];
    const scale = id === work && features.compact ? 0.5 : 1;
    return createTask({
      ...profile,
      role: 'Manager',
      deps: [],
      files: [],
      optionalFiles: [],
      id,
      agent: 'planning',
      cap: 'planning.' + id,
      ...inputRequirements(id === 'design' ? attachments : []),
      preferredEffort: profile.skill === 'reasoning' ? 'low' : 'none',
      input: Math.ceil(profile.input * scale) + size,
      output: Math.ceil(profile.output * scale)
    });
  });
  // Include the requested searches once in the forecast. These examples
  // never enter the runtime task list or the authorized search count.
  const forecast = [...researchTasks(perspectives, taxonomy.agents), ...jobs];
  assignModels(forecast, catalog, {...selection, budget: maxBudget});
  if (forecast.some(job => !job.model)) return null;
  const rows = forecast.map(({name, model, input, output, cost, attachmentTokens = 0, effort, toolCost}) => ({
    name,
    model,
    input: input + attachmentTokens,
    output,
    cost,
    effort,
    toolCost
  }));
  const initial = rows.reduce((sum, row) => sum + row.cost, 0);
  const retry = iterations !== null && iterations > 1 ? jobs[1].cost + jobs[jobs.length - 1].cost : 0;
  return {rows, initial, retry, recommended: roundUp(initial + retry)};
}
