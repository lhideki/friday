import type {Program, ReviewNote} from './computation.ts';
import type {Research} from './models.ts';
import type {Comparison, SummaryTable, Table, TablePreview} from './tables.ts';

export interface Step {
  op: string;
  id: string;
  value: string;
}

export interface Criterion {
  requirement: string;
  steps: Step[];
}

export interface ArtifactSpec {
  title: string;
  summary: string;
  extension: string;
  contract: string;
  languages: string[];
  requirements: string[];
}

export interface ArtifactPart extends Partial<ArtifactSpec> {
  content?: string;
  edits?: {before: string; after: string}[];
  criteria?: Criterion[];
  guide?: string;
  support?: string;
}

export interface Section {
  heading: string;
  body: string;
  topic?: string;
}

export interface Prose {
  lead?: 'answer' | 'discussion';
  title?: string;
  summary?: string;
  sections?: Section[];
  points?: string[];
  criteria?: string[];
  delegation?: {flow: string; production: string; analysis: string};
  support?: string;
}

interface Article {
  title: string;
  summary: string;
  sections: Section[];
}

export interface WritingSpec extends Prose {
  statistics?: SummaryTable;
  assignments?: {id: string; name: string; instance: string; deps: string[]}[];
  conversion?: string;
  previewOnly?: boolean;
  reading?: string;
  headings?: string;
}
export interface Answer extends Article {
  // When present this is a verbatim copy of the first visible section body.
  finalAnswer?: string;
  // Preserve the exact downloadable Markdown of older checkpoints.
  markdownVersion?: 2;
  downloads?: {file: string; label: string}[];
  simulated?: boolean;
  table?: Table & {title?: string; note?: string; tables?: number};
  comparison?: Comparison;
  preview?: TablePreview;
  file?: string;
  notice?: string;
  convert?: boolean;
  previewOnly?: boolean;
  tableBody?: boolean;
}
export interface Findings {
  points: string[];
  table?: SummaryTable;
}

export type AgentOutput =
  | ArtifactPart
  | WritingSpec
  | ReviewNote
  | Program
  | {toolId: string}
  | Pick<Research, 'text' | 'citations'>
  | import('./tasks.ts').ToolVerdict;
