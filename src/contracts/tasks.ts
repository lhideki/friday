import type {Binding, Choice} from './models.ts';

export interface Instruction {
  target: string;
  message: string;
  origin?: string;
  reason?: string;
  event_id?: string;
  topic?: string;
}

export interface ToolRequest {
  name: string;
  purpose: string;
  examples: {input: string; expected: string}[];
  feedback?: string;
  previous?: string;
}

export interface ToolReceipt {
  name: string;
  id: string;
  version: number;
  passed: boolean;
  reused: boolean;
  checks: number;
}

export interface ToolVerdict {
  verdict: 'approve' | 'reject';
  note: string;
  input: string;
  expected: string;
}

export interface Join {
  toolRequest?: ToolRequest;
  via?: string;
  role: string;
  reason: string;
  source?: string;
  from?: string[];
  afterRepair?: boolean;
  afterPass?: boolean;
  proactive?: boolean;
  waitFor?: string[];
  rev?: number;
  iteration?: number;
  evidence?: string;
  count?: number;
  targets?: string[];
}

export interface ModelJob {
  id: string;
  agent: string;
  name: string;
  cap: string;
  role: string;
  perspective?: string;
  focus?: string;
  instructions?: string[];
  webSearch?: boolean;
  cost?: number;
  models?: {generation?: Binding; decision?: Binding};
}

export interface Task extends ModelJob {
  quality: number;
  input: number;
  output: number;
  skill?: string;
  preferredEffort?: string;
  requiredInputs: string[];
  attachmentTokens: number;
  toolCost?: number;
  ranking?: Choice[];
  model: string | null;
  system?: string;
  effort?: string;
  effortReason?: string;
  effortLimited?: boolean;
  proposalLimit?: number;
  // An independent candidate uses the parent's request contract. Only
  // the parent may publish the ranked result.
  parallelFor?: string;
  cost: number;
  reason?: string;
  excluded?: string[];
  instance: string;
  ordinal?: number;
  copies?: number;
  label?: string;
  primaryRole?: string;
  duty?: string;
  cooperation?: string;
  workflow?: string;
  deps: string[];
  needs?: string[];
  files: string[];
  optionalFiles: string[];
  after?: string[];
  instructions: string[];
  tool?: string;
  agentTools?: boolean;
  receipt?: ToolReceipt;
  toolUnavailable?: boolean;
  useSource?: boolean;
  auction?: boolean;
  join?: Join;
  prior?: string;
  fit?: {strategy: string; candidates: string[]};
  subscription?: {task: string; kind: string};
  evidenceLimit?: number;
  supportLimit?: number;
  checkIndices?: number[];
  adjustments?: string[];
  refinement?: boolean;
}

export type TaskSpec = Omit<
  Task,
  'instance' | 'instructions' | 'attachmentTokens' | 'requiredInputs' | 'model' | 'cost'
> &
  Partial<Pick<Task, 'instance' | 'instructions' | 'attachmentTokens' | 'requiredInputs' | 'model' | 'cost'>>;

type Stage = [
  name: string,
  cap: string,
  dependencies: string[],
  files: string[],
  quality: number,
  input: number,
  output: number,
  options?: {tool: string}
];
export type Stages = Record<string, Stage>;

export interface Member {
  id: string;
  role: string;
  label: string;
  tasks: string[];
  addressable: boolean;
  ordinal?: number;
  count?: number;
  agent?: string;
  roles?: string[];
  definition?: string;
  group?: string;
  example?: boolean;
  behavior?: string;
  joined?: boolean;
}

export interface DispatchPolicy {
  sync: string;
  exchange: string;
  priority: Record<string, number>;
  aging: number;
}

export interface Formation {
  topology: string;
  stage: string;
  dispatch: DispatchPolicy;
  roles: string[];
  onDemand: string[];
  research: {count: number; recipient: string; shared: boolean};
  protocols: string[];
  instances: Member[];
}
