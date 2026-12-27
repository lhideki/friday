import type {
  ActivePool,
  Check,
  Member,
  OfficerQuote,
  Plan,
  Report,
  RunEvent,
  StrategyBrief,
  Task
} from '../../src/contracts/index.ts';
import type {Trace} from '../../src/shared/coordination.ts';

export interface Selection {
  node: string;
  pipe?: string | null;
  event?: RunEvent | null;
  pinned?: boolean;
}
export type Select = (node: string, pipe?: string) => void;
export type Seek = (seq: number, pipe?: string) => void;
export type Instruct = (node: string, target: string) => void;

export interface Artifact {
  name: string;
  source: Pick<RunEvent, 'run_id' | 'rev' | 'iteration'> & Partial<Pick<RunEvent, 'seq' | 'task'>>;
}
export type FileActivity = Artifact & {source: RunEvent; action: string; seq: number};
interface Transfer {
  pipeId: string;
  from: string;
  to: string;
  e: RunEvent;
  files: (Artifact & {source: RunEvent})[];
  summary: string;
}
export interface Pipe {
  id: string;
  from: string;
  to: string;
  label: string;
  dash: boolean;
  transfers: Transfer[];
}
export interface Route extends Pipe {
  parts: Pipe[];
}

interface Call {
  start: RunEvent;
  generation?: RunEvent;
  usage?: RunEvent;
  followup?: {generation: RunEvent; usage?: RunEvent};
  decision?: {start?: RunEvent; usage?: RunEvent; skipped?: RunEvent};
}
interface Totals {
  input: number;
  output: number;
  cost: number;
}
export interface StepNode extends Totals {
  id: string;
  title: string;
  role: string;
  description: string;
  reason: string;
  phase: string;
  task?: Task;
  instance?: Member;
  active?: boolean;
  officer?: OfficerQuote;
  feed: {e?: RunEvent | null; action: string; text: string}[];
  calls: Call[];
  artifacts: FileActivity[];
  changes: RunEvent[];
  reusedFrom?: number;
  support?: RunEvent['support'];
  joinEvent?: RunEvent;
}
export interface Card extends StepNode {
  displayMember?: Member;
  step: string;
  steps: StepNode[];
  selected: boolean;
}
export interface Frame {
  plan: Plan;
  nodes: Record<string, StepNode>;
  pipes: Pipe[];
  report?: Report;
  current?: RunEvent;
  status: string;
  completed: number;
  bySeq: Map<number, Transfer[]>;
  reports: Check[];
  observations: RunEvent[];
  joins: RunEvent[];
  scales: RunEvent[];
  pool: ActivePool;
  estimates: RunEvent[];
  interventions: RunEvent[];
  instanceUsage: Map<string, Totals>;
  profile?: StrategyBrief;
  trace: Trace;
  budgetAudit?: RunEvent;
  audit?: RunEvent;
}
