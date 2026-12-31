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
// Only add prerequisites. The initial change count and mandatory actions
// cannot be reduced or replaced after seeing tool output.
export type PlanExtension = Pick<OperationPlan, 'reads' | 'required'>;
// Event numbers start at 1. Offsets count Unicode code points from 0.
export type ReadingRequest = {index: number; from: number; find: string};
export type ReadingPosition = {index: number; offset: number | null};
type DecisionFailure = 'unavailable' | 'invalid' | 'declined';
// A selector's assessment, never evidence of a host capability or
// permission. Keep these finite codes out of the independent checks.
export const openingConcerns = Object.freeze([
  'blocked_input',
  'blocked_tool',
  'blocked_permission',
  'blocked_check',
  'blocked_capacity',
  'blocked_safety'
] as const);
type OpeningConcern = (typeof openingConcerns)[number];
// An optional account of a read-only decision, not a measured shortfall.
// Never retain free-form explanations from a selector.
export const readConcerns = Object.freeze([
  'stop_target',
  'stop_coverage',
  'stop_detail',
  'stop_conflict',
  'stop_tool',
  'stop_capacity',
  'stop_access',
  'stop_safety',
  'stop_other'
] as const);
type ReadConcern = (typeof readConcerns)[number];
type OpeningFailure = 'syntax' | 'length';
type ReadCorrection = 'focus' | 'sources' | 'proposal';
export type Choice =
  | {kind: 'reconsider'; reason: OpeningFailure}
  | {kind: 'reconsiderRead'; reason: ReadCorrection; extend?: PlanExtension}
  | {kind: 'plan'; plan: OperationPlan}
  | {
      kind: 'blocked';
      decision?: DecisionFailure;
      plan?: OperationPlan;
      openingConcern?: OpeningConcern;
      readConcern?: ReadConcern;
    }
  | {kind: 'ready'; focus?: ReadingRequest[]; sources?: number[]}
  | {kind: 'review'; focus: ReadingRequest[]}
  | {kind: 'more'; index: number; from: number; also?: Pick<ReadingRequest, 'index' | 'from'>[]}
  | {kind: 'next'; plan?: OperationPlan; extend?: PlanExtension; actions: Operation[]};
export type LimitShortfall = {kind: 'calls' | 'turns' | 'changes'; required: number; available: number};
export type Shortfall = {kind: 'tool' | 'permission' | 'readback' | 'plan'} | LimitShortfall;
// Optional host classification for ordinary reads. Never forward an error
// message, infer absence from a failure or automatically repeat an action.
export type ReadFailure = 'arguments' | 'execution';
export type Observation = {ok: false; failure?: ReadFailure} | {ok: true; data: string; truncated: boolean};
// Only an ordinary authorized read may offer a fixed-size, immutable
// snapshot. The session supplies its identifier. Only the host sees it.
export interface ReadSnapshot {
  snapshot: string;
  length: number;
}
export interface PageRequest extends ReadSnapshot {
  call: Operation;
  from: number;
}
export interface FirstPage {
  ok: true;
  truncated: true;
  data: string;
  page: ReadSnapshot;
}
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
export interface CallDemand {
  information: number;
  changes: number;
  stateChecks: number;
  rechecks: number;
  preparation: number;
  pages: number;
}
export interface OperationReceipt extends Activity {
  // Remaining requirements at the stop, never counts of completed actions.
  demand?: CallDemand & {hostLimit: number; sessionLimit: number};
  outcome: Outcome;
  shortfall?: Shortfall;
  additionalShortfalls?: readonly LimitShortfall[];
  // Actual read attempts, not the estimated cost or successful matches.
  checkReads?: Readonly<{before: number; after: number; final: number}>;
  decision?: DecisionFailure;
  openingConcern?: OpeningConcern;
  readConcern?: ReadConcern;
  openingFailure?: OpeningFailure;
  readCorrection?: ReadCorrection;
  failedCheck?: 'prepare' | 'before' | 'after' | 'final';
  prepared?: number;
  preparationReads?: number;
  // Later target checks attempted on the first live read, not additional calls.
  preparationAtFirst?: number;
  unavailable?: {truncated: number; empty: number; failed: number};
  revisions?: number;
  reviews?: number;
  pageCalls?: number;
  pagedReads?: number;
  selectedReads?: number;
  handoffFailed?: boolean;
  // Included in turns. The session advances the cursor without another selection.
  automaticPageTurns?: number;
  // Subset of automatic turns serving more than one snapshot.
  packedPageTurns?: number;
  // Automatic turns for an entire additional batch after the minimum.
  additionalPageTurns?: number;
  // Manual turns that actually reached a second snapshot.
  manualPageGroups?: number;
  requiredChanges: number;
  requiredReads: number;
}
export interface OperationEvent {
  kind: ToolKind;
  call: Operation;
  result: Observation;
  focus?: number;
  additionalFocus?: number[];
  // Exact spans of the complete source requested by the selector.
  selection?: {start: number; end: number}[];
  more?: {from: number; length: number; pages: number; shortfall?: Shortfall};
}
export interface OperationContext extends Activity {
  // Fixed UTC reference for interpreting the request, never a deadline.
  referenceTime?: string;
  goal?: OperationPlan;
  openingFailure?: OpeningFailure;
  readCorrection?: ReadCorrection;
  // Re-evaluate the action, not the already incorporated prerequisites.
  extensionKept?: true;
  review?: ReadingPosition[];
  // Optional continuations of the latest batch after mandatory work.
  pageGroups?: {indices: number[]; pages: number}[];
  // Remaining calls and decisions, including final verification.
  minimum?: {calls: number; turns: number};
  // The maximum extra preparations depend on the actual targets and arguments.
  reservation?: Omit<CallDemand, 'preparation' | 'pages'> & {maxPreparation: number};
  remaining: number;
  availableReads: number;
  // Approved proposals are not effects. This is local context only.
  prepared?: Operation[];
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
  // Optional closed list of possible checks. This can further restrict
  // approval, never authorize it. A missing change is not granted and a
  // change with an empty list cannot be independently verified.
  readbacks?: ReadonlyArray<{change: string; reads: readonly string[]}>;
  // With 'all', approve all concrete proposals before the first change.
  // The host must allow repeated policy checks without performing an action.
  // In 'shared' mode, every target in a multi-change plan must be
  // distinct and independently testable from one identical, complete read.
  // A fresh read is still mandatory before and after each mutation.
  preflight?: 'all' | 'shared';
  approve: (action: Operation, phase?: 'prepare' | 'execute') => Confirmation | undefined;
  // Consult the local operation journal, independently of the tool reply.
  lookup: (ticket: string) => OperationProof | undefined;
}
export interface LocalProgram {
  // Optional trusted environment reference. Canonical UTC with milliseconds.
  // This does not attest to freshness, authorization or a journal event.
  referenceTime?: string;
  tools: ReadonlyArray<{name: string; kind: ToolKind}>;
  limits: {calls: number; changes: number; turns: number};
  // A fixed plan or the first choice declares the lower bounds. Neither
  // grants permission to change data. Only the host can do that.
  plan?: OperationPlan;
  // Discard one rejected read proposal. No extra turn, implicit
  // operation, search for a substitute value or change of plan.
  // 'followup' shares the same one correction with additional reads
  // after the required work. Never reclaim the spent decision.
  // 'through-final' also permits a source-only closing choice if a
  // followup was discarded with exactly one decision still available.
  // 'keep-required' also permits a correction with new prerequisites
  // on a read-only plan. Commit those requirements first. Only the
  // proposed operation and the rejected source selection are discarded.
  // 'settled-read' shares this single correction with a host-rejected
  // read proposal. That signal alone may not add prerequisites.
  reconsiderRead?: 'once' | 'followup' | 'through-final' | 'keep-required' | 'settled-read';
  // Let the selector classify a refusal after an actual read attempt.
  assessReads?: 'reasons';
  choose: (context: OperationContext, signal: AbortSignal) => Promise<Choice>;
  writer?: Writer;
  invoke: (
    action: Operation,
    signal: AbortSignal,
    ticket?: string,
    snapshot?: string
  ) => Promise<Observation | FirstPage>;
  // Host opt-in. Finish one needed snapshot or continue checking the
  // same batch after each success. Never invoke the original tool again.
  // In read-only plans, packed may finish multiple observations from
  // the latest batch within the same three-page allowance.
  autoPage?: 'required' | 'batch' | 'packed';
  // With packed, finish an optional read-only batch together only when
  // all its cursors fit in one turn and a closing choice is still possible.
  additionalPages?: 'together';
  // Serve only the next page of the original result. Do not reissue
  // the operation or fetch new data. Offsets count Unicode code points.
  readPage?: (request: PageRequest, signal: AbortSignal) => Promise<(PageRequest & {data: string}) | undefined>;
}
