// Local programs are supplied by a trusted host. Never decode callbacks,
// permissions or success criteria from a run, an HTTP request or model output.
export interface Operation {
  name: string;
  argumentsJson: string;
}
export interface OperationPlan {
  // Information needed BEFORE making changes. Confirmation reads are extra.
  reads: number;
  changes: number;
  required: string[];
}
export type Choice = {kind: 'blocked' | 'ready'} | {kind: 'next'; plan?: OperationPlan; actions: Operation[]};
export type Observation = {ok: false} | {ok: true; data: string; truncated: boolean};
export type ToolKind = 'read' | 'change' | 'describe';
export type Outcome =
  | 'observed'
  | 'confirmed'
  | 'already'
  | 'different'
  | 'unknown'
  | 'unattributed'
  | 'denied'
  | 'blocked'
  | 'infeasible'
  | 'stalled'
  | 'limit'
  | 'invalid'
  | 'incomplete';
export interface Activity {
  turns: number;
  calls: number;
  reads: number;
  changes: number;
  accepted: number;
  attributed: number;
  confirmed: number;
  already: number;
  repeated: number;
  limited: number;
  failures: number;
}
export interface OperationReceipt extends Activity {
  outcome: Outcome;
  requiredChanges: number;
  requiredReads: number;
}
export interface OperationEvent {
  kind: ToolKind;
  call: Operation;
  result: Observation;
}
export interface OperationContext extends Activity {
  remaining: number;
  availableReads: number;
  pendingChanges: number;
  pendingReads: number;
  pendingRequired: string[];
  events: OperationEvent[];
}
export interface Confirmation {
  // 'perform' requires a fresh attributable operation even if the desired
  // state was already present. 'ensure' avoids such a redundant change.
  mode: 'ensure' | 'perform';
  target: string;
  read: Operation;
  matches: (data: string) => boolean | undefined;
}
export interface OperationProof {
  ticket: string;
  actor: string;
  target: string;
  action: Operation;
  // Local journal entry time on the host's performance.now() clock.
  at: number;
  committed: boolean;
}
export interface Writer {
  principal: string;
  approve: (action: Operation) => Confirmation | undefined;
  // Consult the local operation journal, independently of the tool reply.
  lookup: (ticket: string) => OperationProof | undefined;
}
export interface LocalProgram {
  tools: ReadonlyArray<{name: string; kind: ToolKind}>;
  limits: {calls: number; changes: number; turns: number};
  // A fixed plan or the first choice declares the lower bounds. Neither
  // grants permission to change data. Only the host can do that.
  plan?: OperationPlan;
  choose: (context: OperationContext, signal: AbortSignal) => Promise<Choice>;
  writer?: Writer;
  invoke: (action: Operation, signal: AbortSignal, ticket?: string) => Promise<Observation>;
}
