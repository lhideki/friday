import type {BatchAudit, BudgetAudit, Intervention, WorkEstimate} from './budget.ts';
import type {DecisionOutcome, Tokens} from './models.ts';
import type {Plan, Quote, StrategyBrief} from './planning.ts';
import type {Advice, Check, Improvement, ImprovementResult, Reading} from './quality.ts';
import type {Opinion, Report} from './reports.ts';
import type {Recommendation, Transfer} from './requests.ts';
import type {ActivePool, ResumeReview} from './run.ts';
import type {Join, ToolReceipt} from './tasks.ts';

interface Mail {
  id: string;
  event_id: string;
  task: string;
  from: string;
  target: string;
  to: string;
  kind: string;
  priority: number;
  optional?: boolean;
}

export interface QueueEntry {
  task: string;
  kind: string;
  order: number;
  wait: number;
}
export interface DispatchState {
  epoch: string;
  serial: number;
  ready: QueueEntry[];
  mail: Mail[];
  notices: Mail[];
  generating: string[];
}

export interface Trial {
  id: string;
  parent?: string;
  reason: string;
  metric: string;
  name?: string;
  hash?: string;
  before: number;
  value: number;
  threshold?: number;
  accepted: boolean;
}

export interface Review {
  request: Join;
  fit?: {role: string; present: boolean; eligible: boolean; recommended: boolean; source?: string; proposed?: string};
  manager?: WorkEstimate;
  audit?: BudgetAudit;
  before?: BudgetAudit;
  remaining?: number;
  officers?: number;
  repair?: number;
  required?: number;
  desired?: number;
  granted?: number;
  brief?: string;
  reason?: string;
  work?: {task: string; instance: string; model?: string | null; ceiling: number; calls?: Quote[]}[];
  participants?: {id: string; instance: string; name: string; targets: string[]}[];
  approved: boolean;
}

export interface Exchange {
  strategy: string;
  receipts: {task: string; owner: string; duty: string; source: string; cap: string}[];
  messages: {from: string; to: string; protocol: string; source: string}[];
  branches: {group: string; tasks: string[]}[];
  text: string;
}

export interface EventDetail extends Partial<Tokens> {
  receipt?: ToolReceipt;
  definition?: Plan;
  profile?: StrategyBrief;
  estimate?: WorkEstimate;
  active?: ActivePool;
  audit?: BatchAudit;
  budgetAudit?: BudgetAudit;
  queue?: QueueEntry & {priority: number};
  assessment?: DecisionOutcome;
  command?: {name: string; hash: string};
  opinion?: Opinion;
  reading?: Reading;
  advice?: Advice;
  review?: Review;
  intervention?: Intervention;
  support?: {
    role: string;
    note?: string;
    perspective?: string;
    simulatedUser?: boolean;
    reader?: boolean;
    checks?: Check[];
  };
  quality?: ImprovementResult;
  research?: {simulated: boolean; citations: number};
  exchange?: Exchange;
  fit?: Recommendation;
  approval?: ResumeReview;
  worker?: {thread: number; start: number; end: number};
  trial?: Trial;
  timing?: {limitSeconds: number; remainingMs: number; requiredMs: number};
  agent?: string;
  role?: string;
  brief?: string;
  estimateId?: string;
  task?: string;
  instance?: string;
  model?: string | null;
  purpose?: string;
  api?: string;
  previousEffort?: string | null;
  cause?: string;
  actor?: string;
  target?: string;
  phase?: string;
  recommendation?: string;
  previous?: string | null;
  stop?: string;
  stopCode?: string;
  problem?: string;
  changes?: {
    role: string;
    from: number;
    to: number;
    max: number;
    instances: ActivePool[string];
    released?: ActivePool[string];
  }[];
  calls?: Quote[];
  dependencies?: string[];
  inputs?: {task: string; event_id: string; agent: string; message?: string}[];
  received?: Transfer[];
  sent?: Mail[];
  reports?: Check[];
  userChecks?: Check[];
  remaining?: string[];
  targets?: string[];
  affected?: string[];
  issues?: string[];
  system?: string;
  effortReason?: string;
  effort?: string | null;
  cap?: number;
  batch?: number;
  latencyMs?: number;
  toolCost?: number;
  cost?: number;
  httpStatus?: number;
  errorCode?: string;
  parameter?: string;
  discardAfter?: number;
  reusedFrom?: number;
  attempts?: number;
  valid?: number;
  attempt?: number;
  proposal?: Improvement | string;
  report?: Report;
}

export interface RunEvent extends EventDetail {
  run_id: string;
  event_id: string;
  seq: number;
  time: number;
  ms: number;
  rev: number;
  iteration: number;
  type: string;
  text: string;
  status: string;
  reserved: number;
  total: number;
  inputTotal: number;
  outputTotal: number;
  files: string[];
  questionCost?: number;
  questionHeld?: number;
}
