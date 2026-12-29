import type {Registry} from './fleet.ts';
import type {Catalog, Observation, TraceKind} from './models.ts';
import type {ReportActivity} from './reports.ts';
import type {ResumeReview, Snapshot} from './run.ts';

export interface AttachmentLimits {
  count: number;
  bytes: number;
  textBytes: number;
  extensions: string[];
}
export interface DashboardInfo {
  sample: string;
  taxonomy: Registry;
  live: Catalog | null;
  attachmentLimits: AttachmentLimits;
  history: Observation[];
}
export interface Control {
  action: string;
  message?: string;
  target?: string;
  live?: boolean;
  approval?: Partial<ResumeReview>;
}

export interface LiveTrace {
  // Stable row identity; revision advances when more text arrives.
  id: number;
  revision: number;
  anchor: number;
  ms: number;
  agent: string;
  task: string;
  kind: TraceKind;
  text: string;
}
export type RunUpdate = ((Snapshot & {unchanged?: false}) | {unchanged: true}) & {
  activities?: Record<number, ReportActivity>;
  trace?: LiveTrace[];
  settling?: boolean;
};
