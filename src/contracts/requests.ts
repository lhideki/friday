import type {ModelCall} from './models.ts';
import type {Attachment, Configuration, Plan, Quote} from './planning.ts';
import type {ToolRequest} from './tasks.ts';

export interface ResponseFormat {
  type: string;
  json_schema: {
    name: string;
    strict: boolean;
    schema: {type: string; properties: Record<string, object>; required: string[]; additionalProperties: boolean};
  };
}

export interface FleetFit {
  role: string;
  reason: string;
  topic?: string;
}

export interface Recommendation extends FleetFit {
  rev: number;
  task: string;
  iteration: number;
  event_id: string;
}

export type RequestPlan = Pick<Plan, 'catalog' | 'delivery'> &
  Partial<Pick<Plan, 'tasks' | 'attachments' | 'resolved'>> & {
    config: Pick<Configuration, 'mission'> & Partial<Configuration>;
  };

export interface Transfer {
  task: string;
  kind: string;
  message?: string;
  event_id?: string;
}

export interface RequestPart extends ModelCall {
  ceiling: number;
  upperInput: number;
  limit: number;
  prompt: string;
  received?: Transfer[];
}

export type ReservedCall = Quote &
  ModelCall & {
    received?: Transfer[];
  };

export type ShellOutcome = 'notOffered' | 'unused' | 'returned' | 'failed';

export interface Requests {
  shellOutcome?: ShellOutcome;
  toolRequest?: ToolRequest;
  toolDecline?: string;
  generation?: ReservedCall;
  decision?: ReservedCall;
  fit?: FleetFit;
  items: Quote[];
  ceiling: number;
  webSearch?: boolean;
}

export type Inspection =
  | {simulation: true; assignments: number}
  | {languageCount: number; extension: string; criteria: number; bytes: number}
  | {sections: number; points: number; table: boolean; sameOpeningText?: boolean; priorPlanned?: boolean}
  | import('./quality.ts').Check[];

export type RequestContext = [
  spec?: object | null,
  feedback?: unknown[],
  attachments?: Attachment[],
  findings?: object[],
  support?: {instance: string}[],
  implementation?: Inspection,
  prior?: Record<string, unknown>
];
