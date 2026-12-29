import type {Artifacts, Delivery} from './planning.ts';
import type {ImprovementResult, Objective, Rating} from './quality.ts';

export interface Metrics {
  rev?: number;
  roles?: {role: string; cost: number}[];
  costs?: [number, number][];
  tests?: {seq: number; iteration: number; total: number; passed: number; reverted?: boolean}[];
}

export type ApiTotals = Record<string, {count: number; input: number; output: number; cost: number}>;
export interface SearchActivity {
  calls: number;
  citations: number;
  simulated: number;
  pending: number;
}
export interface Preview {
  rev: number;
  iteration: number;
  mobile: boolean;
}
export type DocumentSection = {heading: string; sources: string[]} & (
  | {kind: 'text'; body: string}
  | {kind: 'list' | 'flow'; items: string[]}
  | {kind: 'table'; columns: string[]; rows: string[][]}
  | {kind: 'chart'; unit: string; items: {name: string; value: number; source: string}[]}
  | {kind: 'asset'; asset: 'screen' | 'comparison' | 'table' | 'preview'}
);
export interface AuthoredDocument {
  title: string;
  summary: string;
  sections: DocumentSection[];
}
export interface Opinion {
  role: string;
  model?: string;
  rev: number;
  iteration: number;
  note: string;
  priority?: string;
  document?: AuthoredDocument;
  skipped?: boolean;
}
export interface Repair {
  source: number;
  evidence?: number;
  iteration: number;
  targets: string[];
  issues: string[];
  text: string;
}

export interface ReportSources {
  rev: number;
  manager?: number;
  observer?: number;
  progress?: number;
  preview?: Preview | null;
  repairs: Repair[];
  repair?: {tasks: string[]; expected: number; ceiling: number};
  interventions: {source: number; forecast: number; action: string; text: string; revised?: number}[];
  decided?: string[];
  settled?: string[];
  experiment?: {source: number; attempts: number; valid: number; stopCode: string; text: string};
}

interface Interview {
  role: string;
  source?: number;
  question: string;
  answer: string;
}

export interface ManagerReport extends Interview {
  scope: string;
  progress?: number;
  joinPolicy?: string;
  done: number;
  total: number;
  participants: number;
  searches: number;
  estimate: number;
  remainingEstimate: number;
  delegated: boolean;
  joined: string[];
  researchFiles: {task: string; name: string}[];
  remaining: string[];
  next: string[];
  outputs: string[];
  repair?: ReportSources['repair'];
}

interface Verdict {
  total: number;
  passed: number;
  failures: string[];
}
export interface ObserverReport extends Interview {
  verdict: string;
  limits?: string[];
  fixed: Verdict;
  user: Verdict;
  byApi: ApiTotals;
  improvements: ImprovementResult[];
  interventions: ReportSources['interventions'];
  issues: string[];
  qualityStop?: string;
  stop?: string;
  improvementTarget?: number;
  questionCost?: number;
  spent: number;
  reserved: number;
  budget: number;
  remaining: number;
  experiment?: ReportSources['experiment'];
}

export interface Brief {
  scope: string;
  goal: string;
  steps: string[];
  notes: string[];
  rows: string[][];
  changes: string[];
  preview: boolean;
  mobile?: boolean;
  ratings?: Rating[];
  kind?: string;
  file?: string;
  answer?: boolean;
  downloads?: {file: string; label: string}[];
  comparison?: {iteration: number; description: string};
}

export interface Report {
  retained?: Retained;
  role: string;
  id: string;
  status: string;
  strategy: string;
  title: string;
  summary: string;
  next: string;
  seq: number;
  rev: number;
  iteration: number;
  live?: boolean;
  local: boolean;
  objective?: Objective;
  brief?: Brief;
  manager: ManagerReport;
  observer: ObserverReport;
  metrics: Metrics;
  research: SearchActivity;
  doubts: string[];
  repairs: Repair[];
  opinions?: Opinion[];
}

export interface Retained extends Pick<Delivery, 'format' | 'kind' | 'downloads' | 'file'> {
  iteration: number;
  preview?: boolean;
  source: number;
  objective?: Objective;
  text: string;
}

// A presentation-only appendix. Never stored in the checkpoint or sent
// to the authors, reviewers or a blind evaluation of their documents.
export interface ReportActivity {
  title: string;
  rows: {name: string; summary: string; sources: number[]}[];
}

export interface ReportSnapshot {
  activity?: ReportActivity;
  report: Report;
  files: Artifacts;
}
