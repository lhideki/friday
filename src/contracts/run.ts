import type {OperationReceipt} from '../tools/operations/contract.ts';
import type {DispatchState, RunEvent} from './events.ts';
import type {Provider} from './models.ts';
import type {Features, Files, Ledger, Plan, Proposal} from './planning.ts';
import type {Check, Checkpoint, FuzzyPolicy, Improvement, ImprovementResult, Progress, Reading} from './quality.ts';
import type {ApiTotals, Metrics, Opinion, Report, SearchActivity} from './reports.ts';
import type {Recommendation, ShellOutcome} from './requests.ts';
import type {Instruction, Join} from './tasks.ts';

export type Capture = (image: Uint8Array, name?: string) => void;
export type Runner = (
  files: Files,
  features: Features & {extended?: boolean; measureControls?: FuzzyPolicy},
  signal: AbortSignal,
  capture?: Capture
) => Promise<Check[]> | Check[];

export interface RuntimeOptions {
  dir?: string;
  provider?: Provider;
  pace?: number;
  runner?: Runner;
  inspectUser?: (
    files: Files,
    features: Features,
    signal: AbortSignal,
    policy: FuzzyPolicy
  ) => Promise<Check[]> | Check[];
  metrics?: string;
  recover?: boolean;
}

export interface RunSummary {
  id: string;
  status: string;
  mission: string;
  started: number;
  strategy: string;
  live: boolean;
  local: boolean;
  cost: number;
  budget: number;
  deletable: boolean;
}

export type ActivePool = Record<string, {instance: string; task: string}[]>;

export interface Run extends Checkpoint {
  id: string;
  started: number;
  seq: number;
  ms: number;
  clock: number;
  rev: number;
  status: string;
  plan: Plan;
  reserved: number;
  cost: number;
  input: number;
  output: number;
  pending: Instruction[];
  instructions: Instruction[];
  inflight: string[];
  running: string[];
  avoid: Record<string, string[]>;
  spending: Record<string, number>;
  searchLimit: number;
  searchUsed: number;
  searchActivity?: SearchActivity;
  localOperations?: {receipt?: OperationReceipt};
  writingTools?: Partial<Record<'T2' | 'T3', {event_id: string; outcome: ShellOutcome}>>;
  byApi?: ApiTotals;
  report?: Report;
  questionUsage?: Ledger;
  dispatch?: DispatchState;
  metrics?: Metrics;
  pool?: ActivePool;
  unsent?: Record<string, number>;
  deniedDecisions?: string[];
  fleetAssessment?: Recommendation;
  requests?: Join[];
  officerNotes?: Record<string, Opinion>;
  finalReview?: {
    awaitingResult?: boolean;
    answer?: Reading;
    report?: Reading;
    candidate?: Opinion & {source: string};
    correction?: Reading;
  };
  briefRev?: number;
  lastVerificationMs?: number;
  watching?: boolean;
  researchOffered?: boolean;
  proposal?: Proposal;
  artifactFacts?: object;
  criteriaFacts?: object;
  qualityStop?: string;
  qualityHistory?: ImprovementResult[];
  repairProgress?: {rev: number; verification?: Progress; format?: Progress; findings?: string[]};
  refinement?: {proposal: Improvement; baseline: Checkpoint; start: number; spent: number; ceiling: number};
}

export interface ResumeReview {
  seq: number;
  additional: number;
  fees: number;
  estimate: number;
  reserve: number;
  remaining: number;
  targets: string[];
  manager?: {event_id: string; reason: string; topic: string};
}

export interface Snapshot {
  state: Run;
  events: RunEvent[];
  questionUsage?: Ledger;
  resumeReview?: ResumeReview | null;
}
