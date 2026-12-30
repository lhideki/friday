import type {MetricGoal, Plan, ReviewTarget, StrategyBrief} from './planning.ts';
import type {ReportSources} from './reports.ts';
import type {Join} from './tasks.ts';

export interface FuzzyPolicy {
  trials: number;
  threshold: number;
}

export interface Rating {
  before?: number;
  aspect: string;
  label: string;
  action?: string;
  proposal?: string;
  score: number;
  threshold: number;
  membership: Record<string, number>;
  evidence: string;
  suggested: boolean;
  trials: {width?: number; minSide?: number; size?: number; [key: string]: unknown}[];
}

export interface Objective extends MetricGoal {
  development: number;
  validation: number;
  achieved: boolean;
  gap: number;
}

export interface Check {
  name: string;
  ok: boolean;
  target?: string;
  instance?: string;
  stepsPassed?: number;
  fuzzy?: Rating;
  objective?: Objective;
  recalculation?: {groups: number; columns: number[]};
  calculationQuotesOmitted?: true;
  insight?: string;
  opportunities?: {topic: string; role: string; reason: string}[];
  coverage?: {items: {point: number; present: boolean}[]; unsupported: number};
  citationReview?: {
    mapped: number;
    named: boolean;
    links: number;
    compared: number;
    reversed: number;
    unlinked: number;
  };
}

export interface Progress {
  best: number;
  successes: number;
  steps: number;
  stalled: number;
  patience: number;
}

export interface Finding {
  name: string;
  target: string;
  instance?: string;
}

interface RepairWork {
  instance?: string;
  task: string;
  ceiling: number;
  previousEffort?: string | null;
  effort?: string | null;
  model?: string | null;
  previous?: string | null;
}

export interface Reading {
  target: ReviewTarget;
  source: string;
  rev: number;
  iteration: number;
  verdict: 'clear' | 'revise' | 'unavailable';
  issue?: 'missing' | 'meaning' | 'evidence';
  reason: string;
  criterion?: number;
  section?: number;
}

export interface ReviewInput {
  finding?: Check;
  buffer?: number;
  phase?: 'verification' | 'format' | 'execution' | 'dispatch';
  reports?: Check[];
  work?: RepairWork[];
  stop?: string;
  userChecks?: Check[];
  enhancement?: string;
}

// Evidence for an Owner decision only. No token, control action or change
// to the current run's authorization accompanies this recommendation.
export interface ResourceProposal {
  role: 'Manager';
  reason: 'repair' | 'dispatch' | 'time';
  budget: number;
  spent: number;
  seconds: number;
  elapsedMs: number;
  completed: number;
  jobs: number;
  work: number;
  oversight: number;
  extraBudget: number;
  extraSeconds: number;
  text: string;
}

export interface Advice {
  resources?: ResourceProposal;
  phase: 'verification' | 'format' | 'execution' | 'dispatch';
  decision: string;
  stop?: string;
  rev: number;
  iteration: number;
  iterations: number | null;
  passed: number;
  total: number;
  progress?: Progress;
  issues: Finding[];
  userChecks: Check[];
  recipients: string[];
  resolved: number;
  repeated: number;
  work: RepairWork[];
  required: number;
  budget: number;
  spent: number;
  reserved: number;
  remaining: number;
  shortfall: number;
  text: string;
}

export type Improvement = {reason: string; stop?: never; analysis?: boolean; content?: boolean} & (
  | {role: string; targets?: never; actions?: never}
  | {role?: never; targets: string[]; actions: string[]}
);

export interface ImprovementResult {
  proposal: Improvement;
  iteration: number;
  source: number;
  ceiling: number;
  cost: number;
  before: Record<string, number>;
  after: Record<string, number>;
  accepted: boolean;
  outcome: string;
  mobileBefore?: number;
}

export interface Checkpoint {
  plan: Plan;
  done: string[];
  iteration: number;
  results: Record<string, string>;
  reports: Check[];
  userChecks: Check[];
  batches: Record<string, number>;
  feedback: string[];
  reportSources?: ReportSources;
  observation?: Advice;
  briefing?: StrategyBrief;
  briefEvent?: string;
  declinedRoles?: string[];
  deferredReviews?: Join[];
}
