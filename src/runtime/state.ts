import type {Plan, Run} from '../contracts/index.ts';

export function createRun(plan: Plan, id: string, started: number): Run {
  return {
    id,
    started,
    plan,
    clock: 0,
    running: [],
    seq: 0,
    ms: 0,
    rev: 1,
    iteration: 1,
    status: plan.issues.length ? 'blocked' : 'running',
    done: [],
    reserved: 0,
    cost: 0,
    input: 0,
    output: 0,
    feedback: [],
    pending: [],
    instructions: [],
    reports: [],
    userChecks: [],
    inflight: [],
    results: {},
    batches: {},
    avoid: {},
    spending: {},
    searchLimit: plan.searches,
    searchUsed: 0
  };
}
