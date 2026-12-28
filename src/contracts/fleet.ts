import type {Catalog} from './models.ts';

export interface BudgetPolicy {
  reviews: string[];
  recheckAfterSettlement: boolean;
  extendedAtMultiple: number;
  adviseAfter: number;
  repairReservePercent: number;
  improvementPasses: number;
  improvementTarget: number;
  defaultSeconds: number;
  manualPatience: number;
  repairPatience: number;
  targetTrials: number;
}

export interface Executor {
  role: string;
  skills: string[];
  allow: string[];
  also?: string[];
}

interface Definition {
  name: string;
  definition: string;
  sources: string[];
}

export interface Role extends Definition {
  actor: string;
  group: string;
  output: string;
  aliases?: string[];
  separateFrom?: string[];
  budget?: BudgetPolicy;
  fuzzy?: {trials: number; threshold: number};
}

export interface Structure extends Definition {
  topology: string;
  protocols: string[];
  roles: string[];
  researchTo: string;
  stage: string;
  workAs?: string[];
  mergeAs?: string;
  cues?: string[];
}

export interface Protocol extends Definition {
  sync?: string;
  exchange?: string;
}

interface Concept {
  name: string;
  definition: string;
  aliases?: string[];
  parent?: string;
  related?: string[];
  requires?: string[];
}

export interface InstanceLimits {
  min?: number;
  max: number;
  perspectives?: {name: string; cues: string[]}[];
  approaches?: string[];
}

export interface AgentConfig {
  roleGroups: Record<string, string>;
  roles: Record<
    string,
    Omit<Role, 'actor'> & {
      actor?: string;
      instances?: InstanceLimits;
      executors?: Record<string, Omit<Executor, 'role'>>;
    }
  >;
  capabilities: Record<string, Concept>;
}

export interface FleetConfig {
  version: string;
  commonRoles: {always: string[]; onDemand: string[]};
  dispatch: {priority: Record<string, number>; aging: number};
  structures: Record<string, Structure>;
  protocols: Record<string, Protocol>;
  topologies: Record<string, Definition>;
  concepts: Record<string, Concept>;
  sources: Record<string, {name: string; url: string}>;
}

export interface PolicyConfig {
  catalog: Catalog;
  system2Models: string[];
  modelSkills: Record<string, string>;
  roleDefaults: {roles: string[]; effort: string; models: string[]};
  routing: Record<string, {skill: string; effort: string; focus: string; targetModels?: string[]}>;
  planning: Record<string, {name: string; skill: string; quality: number; input: number; output: number}>;
}

export interface Registry extends FleetConfig, PolicyConfig {
  agents: Record<string, Executor>;
  instances: Record<string, InstanceLimits> & {
    researcher: Required<Pick<InstanceLimits, 'min' | 'max' | 'perspectives'>>;
    worker: Required<Pick<InstanceLimits, 'max' | 'approaches'>>;
  };
  roleGroups: AgentConfig['roleGroups'];
  roles: Record<string, Role> & {
    Observer: Role & {budget: BudgetPolicy};
    UserReviewer: Role & {fuzzy: {trials: number; threshold: number}};
  };
}
