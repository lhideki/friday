import type {Metric} from './computation.ts';
import type {Binding, Catalog} from './models.ts';
import type {Formation, Instruction, Task} from './tasks.ts';
import type {TableRequirements} from './tables.ts';

export interface Upload {
  name: string;
  data: string;
}

export interface FileInfo {
  name: string;
  kind: string;
  size: number;
  inputTokens: number;
}

export type Attachment = FileInfo &
  (
    | {kind: 'text'; text: string; mime?: never; data?: never}
    | {kind: 'pdf' | 'image'; mime: string; data: string; text?: never}
  );

export interface Features {
  operations?: string[];
  compact?: boolean;
  skipReviews?: string[];
  userReview?: boolean;
}

// Agent inputs contain text only. Screenshots stay binary in storage and on download.
export type Files = Record<string, string>;
export type Artifacts = Record<string, string | Uint8Array>;

export interface MetricGoal {
  metric: Metric;
  operator: string;
  value: number;
}

export interface Delivery {
  kind: string;
  format: string;
  name: string;
  goal: string;
  purpose?: string;
  requiredLanguages?: string[];
  notice?: string;
  interactive?: boolean;
  previewOnly?: boolean;
  simulation?: boolean;
  convert?: boolean;
  count?: number;
  file?: string;
  useSource?: boolean;
  goals?: string[];
  downloads?: {file: string; label: string}[];
  metric?: Metric;
  metricGoal?: MetricGoal;
  resultTable?: TableRequirements;
  dynamic?: boolean;
  assisted?: boolean;
  reviewers?: string[];
  resource?: string;
}

export interface Proposal extends Features {
  prepare?: boolean;
  designOnly?: boolean;
  flow?: string;
  metric?: Metric;
  metricGoal?: MetricGoal;
}

export interface Quote extends Binding {
  expected: number;
  ceiling: number;
  shellAllowance?: {schema: number; follow: number};
  limit?: number;
}

export type ReviewTarget = 'answer' | 'report';
export type ReviewMode = 'independent' | 'self';

export interface OfficerQuote {
  reading?: {target: ReviewTarget; instance: string};
  document?: boolean;
  task: string;
  role: string;
  ceiling: number;
  expected: number;
  calls: Quote[];
}

export interface Assessment {
  time?: {
    difficulty: 'routine' | 'standard' | 'complex' | 'advanced';
    minutes: number;
    seconds: number;
    reason: string;
  };
  strategy: string;
  repairPercent: number;
  reason: string;
  budgetReason?: string;
}

export interface Ledger {
  count: number;
  spent: number;
  held: number;
  pending: number;
}

export interface Receipt {
  usage: (import('./models.ts').Usage & import('./models.ts').CallMeta)[];
  count: number;
  spent: number;
  model?: string;
  effort?: string | null;
  fallback?: string;
  assessment?: Assessment;
}

export interface Estimate {
  initial: number;
  retry: number;
  recommended: number;
  role?: string;
  scope: string;
  changes: number;
  amounts: Record<string, number>;
  calls: Record<string, Quote[]>;
  officers?: OfficerQuote[];
  planning?: Receipt;
  userReview?: {count: number; amount: number; estimate: number; decisions: Quote[]; model?: string};
}

export interface Projection extends Pick<Estimate, 'initial' | 'retry' | 'recommended' | 'role'> {
  rows: {
    name: string;
    model: string | null;
    input: number;
    output: number;
    cost: number;
    effort?: string;
    toolCost?: number;
  }[];
}

export interface Configuration {
  mission: string;
  strategy: string;
  mode: string;
  fault: boolean;
  allowJoins: boolean;
  budget: number;
  budgetMode: string;
  seconds: number;
  iterations: number | null;
  model: string;
  autoIterations: boolean;
  autoSeconds: boolean;
  adaptive?: boolean;
  dynamicTools: boolean;
  agentTools?: boolean;
  assessFleet: boolean;
  languageRoles?: boolean;
  finalReview?: ReviewMode;
  decisions: boolean;
  // The user can specify a public topic separately from the private mission.
  searchTopic?: string;
  managerResearch?: string;
  planning?: Receipt;
  approvedOfficers?: OfficerQuote[];
}

export interface MissionInput extends Partial<Configuration> {
  reviewConsent?: string;
  live?: boolean;
  confirm?: boolean;
  attachments?: Upload[];
  compare?: boolean;
  estimateId?: string;
  draftId?: string;
  requestId?: string;
}

export interface PlanOptions extends Partial<Configuration> {
  keepSingle?: boolean;
  instructions?: Instruction[];
  attachments?: Attachment[];
}

export interface StrategyBrief {
  strategy: string;
  name: string;
  definition: string;
  allowJoins: boolean;
  research: Formation['research'];
  budgetPolicy: import('./fleet.ts').BudgetPolicy;
  fuzzy: {trials: number; threshold: number};
  extended: boolean;
  extendedSearch: boolean;
  adaptiveSearch: boolean;
  targetTrials: number;
  workerLimit?: number;
  workerApproaches?: string[];
  topology: string;
  protocols: string[];
  roles: string[];
  tasks: Pick<Task, 'id' | 'role' | 'duty' | 'instance' | 'deps' | 'after'>[];
  focus: string[];
}

export interface Plan {
  reviewConsent?: string;
  comparison?: {rows: Forecast[]; measured: number; generations: number};
  estimateId?: string;
  draftId?: string;
  estimateNotice?: string;
  config: Configuration;
  local: boolean;
  resolved: string;
  observer?: StrategyBrief;
  reason: string;
  suggestedStrategy: string;
  explicitStrategy?: string;
  autoReason: string;
  researchReason?: string;
  formation: Formation;
  researchOnly: boolean;
  searches: number;
  taxonomyVersion: string;
  catalog: Catalog;
  category: string[];
  delivery: Delivery;
  attachments: FileInfo[];
  constraints: string[];
  assumptions: string[];
  features: Features;
  flow?: string;
  improvements?: string[];
  graph: string[][];
  tasks: Task[];
  estimate: number;
  issues: string[];
  outputs: string[];
  officers?: OfficerQuote[];
  budgetEstimate: Estimate | null;
  budgetProjection: Projection | null;
}

export interface Classification {
  category: string[];
  work: string;
  existing: boolean;
  features: Features & Required<Pick<Features, 'compact'>>;
  sync: boolean;
  suggestedStrategy: string;
  explicitStrategy?: string;
  reason: string;
  webSearch: boolean;
  researchers: number;
  perspectives: string[];
  researchReason: string;
  researchAllowed: boolean;
  researchProhibited: boolean;
  artifactRequested: boolean;
  documentRequested: boolean;
  external: boolean;
  purpose: string;
  request: string;
  matches: string[];
}

export interface Forecast {
  strategy: string;
  agents?: number;
  searches: number;
  parallel?: number;
  batches?: number;
  expected: number | null;
  initial?: number;
  retry?: number;
  recommended?: number;
  issue?: string;
  status?: string;
  peak?: number;
}
