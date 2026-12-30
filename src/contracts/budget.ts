import type {Quote} from './planning.ts';

interface WorkQuote {
  task: string;
  instance: string;
  model: string | null;
  effort?: string;
  system?: string;
  expected: number;
  ceiling: number;
  calls: Quote[];
}

export interface BatchAudit {
  strategy: string;
  work: Omit<WorkQuote, 'expected' | 'calls'>[];
  required: number;
  remaining: number;
  searches: number;
  violations: string[];
  stop: 'strategy' | 'budget' | 'search' | null;
}

export interface Allocation {
  instance: string;
  tasks: string[];
  expected: number;
  ceiling: number;
}

export interface WorkEstimate {
  role: string;
  owner: string;
  work: WorkQuote[];
  allocations: Allocation[];
  expected: number;
  ceiling: number;
}

export interface Account {
  instance: string;
  expected: number;
  ceiling: number;
  spent: number;
  required: number;
}

export interface BudgetAudit {
  role: string;
  budget: number;
  spent: number;
  reserved: number;
  remaining: number;
  expected: number;
  ceiling: number;
  required: number;
  buffer: number;
  forecast: number;
  peak: number;
  shortfall: number;
  decision: string;
  accounts: Account[];
}

export interface FundingOutlook {
  // Advisory only. The Observer still checks each real batch at its ceiling.
  peak: number;
  retry: number;
  batches: number;
}

export interface Intervention {
  outlook?: FundingOutlook;
  role: string;
  action: string;
  phase?: string;
  task?: string;
  previous?: string | null;
  model?: string | null;
  roleRequested?: string;
  before: BudgetAudit;
  after?: BudgetAudit | null;
  waitFor?: string[];
  deferred?: string[];
  saving?: number;
}
