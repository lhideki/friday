import type {RunEvent} from './events.ts';
import type {Bill} from './models.ts';
import type {Ledger, Plan} from './planning.ts';
import type {ReportSnapshot} from './reports.ts';

export interface JournalEntry {
  seq: number;
  rev: number;
  iteration: number;
  type: string;
  task?: string;
  text: string;
}
interface Assignment {
  id: string;
  name: string;
  role: string;
  cap: string;
  duty?: string;
  local: boolean;
  rev: number;
  seq: number;
  model: string | null;
  decision?: string;
  effort?: string;
  reason?: string;
  dependencies: string[];
}
export interface CallRecord {
  seq: number;
  task: string;
  model: string;
  effort?: string | null;
  api: string;
  cost: number;
  input: number;
  output: number;
  searchCalls?: number;
}
export interface JournalSummary {
  id: string;
  role: string;
  label: string;
  ordinal?: number;
  count?: number;
  behavior?: string;
  roles: string[];
  cost: number;
  active: boolean;
  entries: JournalEntry[];
}
export interface AgentRecord extends JournalSummary {
  aliases: string[];
  tasks: Assignment[];
  calls: CallRecord[];
  live?: boolean;
}
export interface Journal {
  members: AgentRecord[];
  officers: Record<string, JournalEntry[]>;
  events: RunEvent[];
  plan: Plan;
  definition: number;
}
export interface Fact {
  event: number;
  text: string;
  instance?: string;
  sources?: number[];
}
export interface QuestionContext extends ReportSnapshot {
  journal: Journal;
}

export interface Reply {
  role?: string;
  instance?: string;
  section?: string;
  answer: string;
  sources: number[];
}

export interface Question {
  question: string;
  target?: string;
  at?: number;
  latest?: boolean;
  requestId?: string;
}

export interface ResponseRecord extends Reply {
  seq: number;
  rev: number;
  target: string;
  question: string;
  known: boolean;
  consulted: string[];
  participants?: string[];
  inference?: Omit<Bill<Reply>, 'assessment'>;
  method?: 'record' | 'model';
  reason?: string;
  account?: Ledger;
}

export interface QuestionView {
  seq: number;
  members: JournalSummary[];
  officers: Journal['officers'];
  records: ResponseRecord[];
  account: Ledger;
}
