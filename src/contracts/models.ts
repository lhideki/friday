import type {Quote} from './planning.ts';
import type {ResponseFormat} from './requests.ts';

// Prices are dollars per million tokens. Run costs and reservations use whole microdollars.
export interface Prices {
  input: number;
  output: number;
  cached?: number;
  write?: number;
}

export interface Model extends Prices {
  id: string;
  quality: number;
  context?: number;
  outputLimit?: number;
  inputs?: string[];
  outputs?: string[];
  skills?: string[];
  efforts?: string[];
  effort?: string;
  systems?: string[];
  system?: string;
  decisions?: boolean;
  decisionOnly?: boolean;
  structured?: boolean;
  webSearch?: boolean;
  tools?: boolean;
  reference?: string;
  profile?: string;
}

export interface Catalog {
  version?: string;
  source: string;
  live?: boolean;
  models: Model[];
  discovery?: {
    checkedAt: number;
    error: string;
    count?: number;
    groups?: Record<string, number>;
    excluded?: string[];
  };
}

// SQLite reports NULL for averages and totals with no metered samples.
export interface Observation extends Partial<Record<keyof Prices, number | null>> {
  model: string;
  cap: string;
  agent: string;
  count: number;
  passed: number;
  api?: string | null;
  system?: string | null;
  effort?: string | null;
  metered?: number;
  cost?: number | null;
  retries?: number;
  last?: number;
  avgMs?: number | null;
}

export interface Selection {
  mode: string;
  workflow?: string;
  allowJoins?: boolean;
  single?: boolean;
  preferred?: string;
  seconds: number;
  budget: number;
  context: number;
  history: Observation[];
  avoid?: Record<string, string[]>;
  repairFrom?: Record<string, {effort?: string | null}>;
  disableDecisions?: boolean;
}

export interface Choice {
  id: string;
  quality: number;
  score: number;
  cost: number;
  system: string;
  effort?: string;
  effortReason: string;
  mismatch: number;
  reliability: number;
  reasons: string[];
  stats?: Observation;
}

export interface Binding {
  purpose: string;
  api: string;
  model: string;
  system?: string;
  effort?: string | null;
  effortReason?: string;
  expected: number;
  focus?: string;
  input?: number;
}

interface WebActions {
  search: number;
  open_page: number;
  find_in_page: number;
  unknown: number;
  incomplete: number;
}

export interface Tokens {
  input: number;
  output: number;
  cached?: number;
  write?: number;
  reasoningTokens?: number;
  searchCalls?: number;
  webActions?: WebActions;
}

export interface Usage extends Tokens {
  assessment?: DecisionOutcome;
  latencyMs: number;
  toolCost: number;
  cost: number;
}

export interface Annotation {
  type: string;
  url: string;
  title?: string;
  start_index: number;
  end_index: number;
}

export interface ModelReply extends Tokens {
  // A terminal reason, never a partial command or text.
  incomplete?: 'max_output_tokens';
  shellCall?: {id: string; arguments: string};
  model?: string;
  text?: string;
  answers?: {name?: string; type: string; choice: string; confidence: number}[];
  annotations?: Annotation[];
  searched?: boolean;
}

export type TraceKind = 'output' | 'summary' | 'tool';

export interface ModelCall {
  onTrace?: (kind: TraceKind, text: string) => void;
  shell?: boolean;
  model: string;
  upperInput?: number;
  purpose?: string;
  api?: string;
  system?: string;
  effort?: string | null;
  prompt?: string;
  body?: {model: string; input: string; questions: object[]};
  limit?: number;
  signal?: AbortSignal;
  task?: string;
  parts?: object[];
  workflow?: string;
  webSearch?: boolean;
  adjustments?: string[];
  format?: ResponseFormat;
  instance?: string;
  agentName?: string;
  role?: string;
}

export interface Provider {
  catalog: Catalog;
  complete?: (call: ModelCall) => Promise<ModelReply>;
  decide?: (call: ModelCall) => Promise<ModelReply>;
  refresh?: (force?: boolean) => Promise<Catalog>;
}

// Local accounting callbacks belong to the SDK turn, never to the provider.
export interface AgentCall extends ModelCall {
  beforeSend?: () => void;
  onCancelled?: (reply: ModelReply) => void;
}

// Narrow transport seam for OpenAI-compatible adapters and offline tests.
export type Send = (
  url: string,
  options: RequestInit
) => Promise<Pick<Response, 'ok' | 'status' | 'json'> & Partial<Pick<Response, 'headers' | 'body'>>>;

export interface DecisionOutcome {
  status: string;
  text: string;
  choice?: string;
  confidence?: number;
  apply?: boolean;
}

export interface Research {
  perspective: string;
  text: string;
  mock?: boolean;
  citations: {url: string; title: string; start: number; end: number}[];
}

export interface LanguageProfile {
  task: string;
  skill?: string;
  instruction: string;
  properties: Record<string, {type: string; enum?: (string | number)[]; items?: object}>;
}

export interface LanguageInput extends LanguageProfile {
  role: string;
  request: string;
  instance?: string;
  context?: object;
  contextBytes?: number;
  limit?: number;
  effort?: string;
  model?: string;
  decisions?: boolean;
  available?: number;
  preferred?: string;
  history?: Observation[];
}

export interface CallMeta {
  task: string;
  role: string;
  instance: string;
  agent: string;
  api: string;
  purpose: string;
  system?: string;
  effort?: string | null;
  model: string;
  cap: number;
  httpStatus?: number;
}

export interface LanguageOptions {
  context?: object;
  signal: AbortSignal;
  before: (meta: CallMeta) => void;
  settle: (meta: CallMeta, usage: Usage) => void;
  skip: (meta: CallMeta) => void;
  denied?: string[];
  agents?: {
    invoke(provider: Provider, scope: string, role: string, instance: string, call: AgentCall): Promise<ModelReply>;
  };
  scope?: string;
}

export interface LanguageJob {
  task: string;
  role: string;
  instance: string;
  format: {
    type: 'json_schema';
    json_schema: {
      name: string;
      strict: true;
      schema: {
        type: 'object';
        additionalProperties: false;
        required: string[];
        properties: LanguageProfile['properties'];
      };
    };
  };
  header: string;
  contextBytes?: number;
  content: string;
  calls: (Quote & Pick<ModelCall, 'body'>)[];
  ceiling: number;
  expected: number;
}

export type LanguageResponse = Record<string, string | number | boolean | number[]>;

export interface Consultation<T> {
  scope: string;
  run?: string | null;
  job: LanguageJob;
  limit: number;
  requestId?: string;
  kind: string;
  key?: string;
  interpret: (data: LanguageResponse) => T;
}

export interface Bill<T> {
  kind: string;
  role: string;
  model: string;
  effort?: string | null;
  usage: (CallMeta & Usage)[];
  key?: string;
  fallback?: string;
  assessment?: T;
  denied?: number;
  cost?: number;
  reserved?: number;
}
