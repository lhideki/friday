import type {EventDetail, Trial} from './events.ts';
import type {MetricGoal} from './planning.ts';
import type {Objective} from './quality.ts';
import type {Table, TableRequirements, TableSource} from './tables.ts';

export type Metric = 'accuracy' | 'precision' | 'recall' | 'f1';

export interface Dataset {
  name: string;
  source?: string;
  id?: string;
  target?: string;
  labels?: string[];
  files: TableSource[];
}

export interface CalculationSpec {
  dataset?: string;
  source?: string;
  inputs?: number;
  shape?: {columns: number; rows: number}[];
  resultTable?: TableRequirements;
  goals?: string[];
  metricGoal?: MetricGoal;
  toolAttempts?: number;
  searchPatience?: number;
  extendedSearch?: boolean;
  research?: {sources: string[]};
  assignment?: ReviewNote;
  rounds?: number;
}

export interface PredictionSpec extends CalculationSpec {
  dataset: string;
  labels: string[];
  trainHash: string;
  testHash: string;
  id: string;
  target: string;
  train: number;
  test: number;
  seed: number;
  folds: number;
  holdoutFraction: number;
  threshold: number;
  metric: Metric;
  fields?: {key: string; type: string}[];
}

export interface Example {
  id: string;
  fields: Record<string, string>;
}
export interface Labeled extends Example {
  y: number;
}
export interface ValidationRow {
  id: string;
  y: number;
  fold: number;
  [prediction: string]: string | number;
}
export interface Scored {
  y: number;
  predicted: number;
}

export interface Calculation {
  spec: CalculationSpec;
  tables?: Table[];
  texts?: string[];
  input?: {instruction: string; tables: Table[]; texts: string[]};
  stopOnPlateau?: boolean;
}
export interface PredictionData extends Calculation {
  spec: PredictionSpec;
  features: string[];
  labeled: Labeled[];
  unlabeled: Example[];
}
export type TrainingData = Pick<PredictionData, 'features' | 'spec' | 'labeled'>;
export interface MeasurementJob {
  stage: string;
  data: Pick<Calculation, 'texts' | 'tables'>;
}
export type PredictionJob =
  | {stage: 'cap.fit'; rounds: number; data: TrainingData; ranking?: never}
  | {stage: 'cap.predict'; rounds: number; data: PredictionData; ranking: Ranking};

export type Split = {train: Labeled[]; query: Example[]};

export interface Scores extends Record<Metric, number> {
  count: number;
  correct: number;
  tp: number;
  tn: number;
  fp: number;
  fn: number;
}
export interface GroupSplit {
  folds: Labeled[][];
  groups: number;
}
type GroupCheck = {unavailable: true} | (Scores & {groups: number; folds: number; unavailable?: false});

export type Forest = {method: 'forest'; depth: number; leaf: number; trees: number; penalty?: never};
export type Logistic = {method: 'logistic'; penalty: number; depth?: never; leaf?: never; trees?: never};
type Other = {method: 'majority' | 'generated'; depth?: never; leaf?: never; trees?: never; penalty?: never};
export type Candidate = (Forest | Logistic | Other) & {
  id: string;
  name: string;
  round: number;
  threshold?: number;
  hash?: string;
  extra?: boolean;
  adaptive?: boolean;
  parent?: string;
  reason?: string;
};
export type Assessed = Candidate & Scores & {folds: number[]};
export interface Search {
  trials: Trial[];
  stop: string;
  initial?: number;
  thresholds?: number;
  stopCode?: string;
  attempts?: number;
}
export interface Ranking {
  results: Assessed[];
  best: string;
  search?: Search;
  groupCheck?: GroupCheck;
  programs?: Program[];
}

export interface PredictionMetrics extends PredictionSpec {
  development: number;
  rounds: number;
  selected: string;
  model: string;
  search?: Search;
  initialThreshold?: number;
  candidates: Assessed[];
  validation: Scores;
  baseline: Scores;
  predictions: {positive: number; negative: number; count: number};
  groupCheck?: GroupCheck;
  objective?: Objective;
}

export interface Program {
  name: string;
  hypothesis: string;
  command: string;
  hash: string;
  rejected?: never;
}
export type ToolProposal = Program | {rejected: string; name?: never};
export type ToolRecord = (
  event: Pick<EventDetail, 'trial' | 'command' | 'timing'> & {
    attempts?: number;
    valid?: number;
    attempt?: number;
    workerTask?: string;
    problem?: string;
    stop?: string;
    stopCode?: string;
    thread?: number;
    start?: number;
    end?: number;
  }
) => void;
export interface Attempt {
  name?: string;
  value?: number;
  threshold?: number;
  fp?: number;
  fn?: number;
  problem?: string;
}
export interface ExperimentProgress {
  attempt: number;
  batches?: number;
  problem?: string;
  metric?: string;
  goal?: MetricGoal;
  stale?: number;
  history?: Attempt[];
  best?: {name: string; score: number; folds: number[]; fp: number; fn: number};
}
export interface WorkerProposal {
  workerTask: string;
  program: ToolProposal;
}
export type ProposalResult =
  | {stop: string; timing?: EventDetail['timing']; program?: never}
  | {program: ToolProposal; peers?: WorkerProposal[]; stop?: never; timing?: never};
export type Propose = (progress: ExperimentProgress) => Promise<ProposalResult>;
export interface ReviewNote {
  technical?: string;
  user?: string;
  note?: string;
}
