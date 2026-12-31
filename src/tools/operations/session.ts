import {
  key,
  normalize,
  operation,
  operationName as name,
  proven,
  resolveCheck,
  matches,
  type Change
} from './checks.ts';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {openingConcerns, readConcerns} from './contract.ts';
import {continuation, firstPage, matchesPageGroup} from './pages.ts';
import {collectReadings, positions, selectedRanges} from './readings.ts';
import {demandFor, sessionLimits, minimumFor, requirements, shortage, shortages, type Routes} from './plan.ts';
import type {
  Activity,
  CallDemand,
  Choice,
  Confirmation,
  LocalProgram,
  Observation,
  Operation,
  OperationEvent,
  OperationPlan,
  PlanExtension,
  OperationReceipt,
  Outcome,
  ReadingPosition,
  Shortfall,
  ToolKind,
  Writer
} from './contract.ts';

const nonnegative = z.number().int().nonnegative();
const limits = z.strictObject({
  calls: nonnegative.min(1).max(sessionLimits.calls),
  changes: nonnegative.max(sessionLimits.changes),
  turns: nonnegative.min(1).max(sessionLimits.turns)
});
const tools = z
  .array(z.strictObject({name, kind: z.enum(['read', 'change', 'describe'])}))
  .min(1)
  .max(128);
const plan = z.strictObject({reads: nonnegative, changes: nonnegative, required: z.array(name).max(16)});
const readbacks = z.array(z.strictObject({change: name, reads: z.array(name).max(128)})).max(128);
const extension = z.strictObject({reads: nonnegative.max(16), required: z.array(name).max(16)});
const focus = z
  .array(
    z.strictObject({
      index: nonnegative.min(1).max(16),
      from: nonnegative.max(16000),
      find: z.string().max(96)
    })
  )
  .min(1)
  .max(3);
const pagePosition = z.strictObject({index: nonnegative.min(1).max(16), from: nonnegative.min(1).max(16000)});
const choice = z.union([
  z.strictObject({kind: z.literal('reconsider'), reason: z.enum(['syntax', 'length'])}),
  z.strictObject({
    kind: z.literal('reconsiderRead'),
    reason: z.enum(['focus', 'sources', 'proposal']),
    extend: extension.optional()
  }),
  z.strictObject({kind: z.literal('plan'), plan}),
  z.strictObject({
    kind: z.literal('blocked'),
    decision: z.enum(['unavailable', 'invalid', 'declined']).optional(),
    openingConcern: z.enum(openingConcerns).optional(),
    readConcern: z.enum(readConcerns).optional(),
    plan: plan.optional()
  }),
  z.strictObject({
    kind: z.literal('ready'),
    focus: focus.optional(),
    sources: z.array(nonnegative.min(1).max(16)).min(1).max(16).optional()
  }),
  z.strictObject({kind: z.literal('review'), focus}),
  pagePosition.extend({kind: z.literal('more'), also: z.array(pagePosition).min(1).max(2).optional()}),
  z.strictObject({
    kind: z.literal('next'),
    plan: plan.optional(),
    extend: extension.optional(),
    actions: z.array(operation).min(1).max(3)
  })
]);
const reply = z.union([
  z.strictObject({ok: z.literal(false)}),
  z.strictObject({ok: z.literal(true), data: z.string().max(16000), truncated: z.boolean()})
]);
const readFailure = z.strictObject({ok: z.literal(false), failure: z.enum(['arguments', 'execution'])});
const researchReply = z.union([reply, readFailure]);

export interface OperationResult {
  receipt: OperationReceipt;
  // Local only. A caller must not put these in the event journal.
  referenceTime?: string;
  events: OperationEvent[];
}
export function fulfilled({outcome}: OperationReceipt) {
  return outcome === 'observed' || outcome === 'confirmed' || outcome === 'already';
}

// A session is scoped to one approved, disposable local environment. No model
// API, shell, filesystem or network is accessible through a tool name.
export async function runOperations(host: LocalProgram, signal: AbortSignal): Promise<OperationResult> {
  const activity: Activity = {
    turns: 0,
    calls: 0,
    reads: 0,
    changes: 0,
    accepted: 0,
    attributed: 0,
    confirmed: 0,
    already: 0,
    repeated: 0,
    limited: 0,
    failures: 0
  };
  const events: OperationEvent[] = [];
  const requestedTime = host.referenceTime;
  const referenceTime =
    typeof requestedTime === 'string' &&
    requestedTime.length === 24 &&
    Number.isFinite(Date.parse(requestedTime)) &&
    new Date(requestedTime).toISOString() === requestedTime
      ? requestedTime
      : undefined;
  let goal: OperationPlan | undefined;
  const pages = new Map<OperationEvent, NonNullable<ReturnType<typeof continuation>>>();
  let pageCalls = 0,
    pagedReads = 0,
    automaticPageTurns = 0,
    packedPageTurns = 0,
    additionalPageTurns = 0,
    manualPageGroups = 0;
  function discardPages() {
    for (const event of pages.keys()) delete event.more;
    pages.clear();
  }
  let revisions = 0;
  let openingFailure: OperationReceipt['openingFailure'];
  let openingConcern: OperationReceipt['openingConcern'];
  const assessReads = host.assessReads === 'reasons';
  let readConcern: OperationReceipt['readConcern'];
  const reconsiderRead = host.reconsiderRead;
  const allowDiscard = reconsiderRead === 'settled-read';
  const keepRequired = reconsiderRead === 'keep-required' || allowDiscard;
  const allowClosing = reconsiderRead === 'through-final' || keepRequired;
  const allowFollowup = reconsiderRead === 'followup' || allowClosing;
  const allowCorrection = reconsiderRead === 'once' || allowFollowup;
  let correction:
    | {reason: NonNullable<OperationReceipt['readCorrection']>; turn: number; closing: boolean; extended: boolean}
    | undefined;
  let review: ReadingPosition[] | undefined;
  const reviewed = new Set<string>();
  let prepared = 0,
    preparationReads = 0,
    preparationAtFirst = 0;
  const firstProbes: Confirmation[] = [];
  let failedCheck: OperationReceipt['failedCheck'];
  let additionalShortfalls: OperationReceipt['additionalShortfalls'];
  const checkReads = {before: 0, after: 0, final: 0};
  const finish = (
    outcome: Outcome,
    shortfall?: Shortfall,
    decision?: OperationReceipt['decision'],
    requested?: CallDemand
  ): OperationResult => {
    discardPages();
    const {unavailable} = collectReadings(events);
    const selectedReads = events.filter(e => e.selection).length;
    const demand =
      (shortfall?.kind === 'calls' || additionalShortfalls?.some(x => x.kind === 'calls')) && goal
        ? {
            ...(requested ??
              demandFor(
                goal.changes,
                pending(),
                neededReads() + remaining('describe'),
                checkedAt === activity.calls,
                shared
              )),
            hostLimit: max.calls,
            sessionLimit: sessionLimits.calls
          }
        : undefined;
    return {
      receipt: {
        ...activity,
        outcome,
        ...(shortfall ? {shortfall: Object.freeze(shortfall)} : {}),
        ...(additionalShortfalls ? {additionalShortfalls} : {}),
        ...(checkReads.before ? {checkReads: Object.freeze({...checkReads})} : {}),
        ...(demand ? {demand: Object.freeze(demand)} : {}),
        ...(decision ? {decision} : {}),
        ...(openingConcern ? {openingConcern} : {}),
        ...(readConcern ? {readConcern} : {}),
        ...(openingFailure ? {openingFailure} : {}),
        ...(correction ? {readCorrection: correction.reason} : {}),
        ...(failedCheck ? {failedCheck} : {}),
        ...(prepared ? {prepared, preparationReads} : {}),
        ...(preparationAtFirst ? {preparationAtFirst} : {}),
        ...(Object.values(unavailable).some(n => n > 0) ? {unavailable: Object.freeze(unavailable)} : {}),
        ...(revisions ? {revisions} : {}),
        ...(pageCalls ? {pageCalls, pagedReads} : {}),
        ...(selectedReads ? {selectedReads} : {}),
        ...(automaticPageTurns ? {automaticPageTurns} : {}),
        ...(packedPageTurns ? {packedPageTurns} : {}),
        ...(additionalPageTurns ? {additionalPageTurns} : {}),
        ...(manualPageGroups ? {manualPageGroups} : {}),
        ...(reviewed.size ? {reviews: reviewed.size} : {}),
        requiredChanges: goal?.changes ?? 0,
        requiredReads: goal?.reads ?? 0
      },
      ...(referenceTime ? {referenceTime} : {}),
      events
    };
  };
  if (requestedTime !== undefined && !referenceTime) return finish('invalid');
  const scope = limits.safeParse(host.limits),
    catalog = tools.safeParse(host.tools);
  if (!scope.success || !catalog.success) return finish('invalid');
  const max = scope.data;
  const allowed = new Map(catalog.data.map(t => [t.name, t.kind]));
  if (allowed.size !== catalog.data.length) return finish('invalid');
  const {choose, invoke, readPage, autoPage, additionalPages} = host;
  const writer = host.writer && {...host.writer};
  if (writer?.preflight !== undefined && !['all', 'shared'].includes(writer.preflight)) return finish('invalid');
  const shared = writer?.preflight === 'shared';
  let routes: Routes | undefined;
  if (writer?.readbacks !== undefined) {
    const parsed = readbacks.safeParse(writer.readbacks);
    if (!parsed.success) return finish('invalid');
    routes = new Map(parsed.data.map(({change, reads}) => [change, new Set(reads)]));
    if (
      routes.size !== parsed.data.length ||
      parsed.data.some(
        ({change, reads}) =>
          allowed.get(change) !== 'change' ||
          reads.some(id => allowed.get(id) !== 'read') ||
          new Set(reads).size !== reads.length
      )
    )
      return finish('invalid');
  }
  const reads = new Set<string>(),
    changes = new Set<string>(),
    used = new Set<string>();
  const checks: Confirmation[] = [];
  const drafts: Change[] = [];
  const unproposed = () => pending() - drafts.length;
  const pending = () => (goal?.changes ?? 0) - activity.confirmed - activity.already;
  // Reserve three calls per outstanding change and a final read for each
  // earlier target that a later change might invalidate.
  // Once all changes are done, another observation invalidates the
  // freshness of the last check as well. Hold its read *before* acting.
  let checkedAt = 0;
  const available = () =>
    max.calls - activity.calls - minimumFor(goal?.changes ?? 0, pending(), 0, false, shared).calls;
  const missing = () => goal?.required.filter(id => !used.has(id) && !drafts.some(d => d.call.name === id)) ?? [];
  const remaining = (kind: ToolKind, proposed?: string) =>
    missing().filter(id => id !== proposed && allowed.get(id) === kind).length;
  // Reserve distinct mandatory tools as well as the minimum number of reads.
  // Only a successful complete read can satisfy both requirements at once.
  const neededReads = (proposed?: string) =>
    Math.max(
      (goal?.reads ?? 0) - activity.reads - (proposed && allowed.get(proposed) === 'read' ? 1 : 0),
      remaining('read', proposed)
    );
  const room = () => available() - neededReads() - remaining('describe');
  const minimum = () => {
    const rest = minimumFor(
      goal?.changes ?? 0,
      pending(),
      neededReads() + remaining('describe'),
      checkedAt === activity.calls,
      shared
    );
    return {...rest, turns: rest.turns - drafts.length};
  };
  function reservation() {
    const {information, changes, stateChecks, rechecks} = demandFor(
      goal!.changes,
      pending(),
      neededReads() + remaining('describe'),
      checkedAt === activity.calls,
      shared
    );
    let maxPreparation = 0;
    if (writer?.preflight === 'all' && pending() > 1) {
      // Only a distinct, not yet observed query could add a preparation
      // read. Each proposal still to come could add one more such query.
      const outstanding = new Set(drafts.slice(1).map(d => key(d.rule.read)));
      if (drafts.length) outstanding.delete(key(drafts[0].rule.read));
      for (const e of events) if (e.kind === 'read') outstanding.delete(key(e.call));
      maxPreparation = drafts.length ? outstanding.size + unproposed() : pending() - 1;
    }
    return {information, changes, stateChecks, rechecks, maxPreparation};
  }
  function checkPlan(current = false, opening?: (Operation | undefined)[]) {
    if (!goal) return;
    const problem = requirements(goal, allowed, writer, routes);
    // Inconsistent counts or unknown capabilities do not establish a valid
    // lower bound. A missing approval or readback can coexist with a deficit.
    if (problem?.kind === 'plan' || problem?.kind === 'tool') return problem;
    const needed = {...minimum(), changes: pending()};
    if (opening?.every((x): x is Operation => !!x && allowed.has(x.name) && allowed.get(x.name) !== 'change')) {
      // The first choice can be shorter than an ordinary batch. Count
      // only what those exact calls could supply even if all succeed.
      const names = new Set(opening.map(x => x.name));
      const reads = new Set(opening.filter(x => allowed.get(x.name) === 'read').map(key));
      const left = (kind: ToolKind) => missing().filter(id => allowed.get(id) === kind && !names.has(id)).length;
      const information = Math.max(goal.reads - reads.size, left('read')) + left('describe');
      needed.turns = 1 + minimumFor(goal.changes, pending(), information, false, shared).turns;
    }
    const deficits = shortages(needed, {
      calls: max.calls - activity.calls,
      changes: max.changes - activity.changes,
      turns: max.turns - activity.turns + Number(current)
    });
    const primary = problem ?? deficits.shift();
    // Every failed checkPlan terminates the session here. Keep the
    // original primary reason and report any other independent limits.
    if (deficits.length) additionalShortfalls = Object.freeze(deficits.map(x => Object.freeze(x)));
    return primary;
  }
  // No operation is executed here. Ordinary replanning and a fresh
  // selection must count additions from the same committed lower bound.
  function extendGoal(extra: PlanExtension) {
    const prior = goal;
    if (
      !prior ||
      !events.length ||
      checks.length ||
      (!extra.reads && !extra.required.length) ||
      extra.required.some(id => used.has(id) || prior.required.includes(id) || allowed.get(id) === 'change')
    )
      return false;
    const updated = plan.safeParse({
      changes: prior.changes,
      reads: Math.max(prior.reads, activity.reads) + extra.reads,
      required: [...prior.required, ...extra.required]
    });
    if (!updated.success) return false;
    goal = updated.data;
    revisions++;
    return true;
  }
  if (host.plan !== undefined) {
    const fixed = plan.safeParse(host.plan);
    if (!fixed.success) return finish('invalid');
    goal = fixed.data;
    const issue = checkPlan();
    if (issue) return finish('infeasible', issue);
  }
  async function perform(call: Operation, kind: ToolKind, ticket?: string): Promise<Observation> {
    signal.throwIfAborted();
    if (activity.calls >= max.calls || allowed.get(call.name) !== kind) throw Error('許可された操作条件を超えました。');
    activity.calls++;
    if (kind === 'change') activity.changes++;
    const event: OperationEvent = {kind, call, result: {ok: false}};
    try {
      const snapshot = readPage && kind === 'read' && !checks.length && !drafts.length ? randomUUID() : undefined;
      const raw = snapshot
        ? await invoke({...call}, signal, undefined, snapshot)
        : await invoke({...call}, signal, ticket);
      const response = (goal?.changes === 0 && kind === 'read' ? researchReply : reply).safeParse(raw);
      if (response.success) event.result = response.data;
      else if (snapshot) {
        const start = firstPage.safeParse(raw);
        if (start.success && start.data.page.snapshot === snapshot) {
          const {page, ...value} = start.data;
          event.result = value;
          const next = continuation(event, page);
          if (next) pages.set(event, next);
          else event.result = {ok: false};
        }
      }
    } catch {
      // An operation may have taken effect despite a lost reply. Never repeat it.
    }
    signal.throwIfAborted();
    const {result} = event;
    if (!result.ok) activity.failures++;
    else if (kind === 'change') activity.accepted++;
    events.push(event);
    return result;
  }
  function inspect(read: Operation, phase: keyof typeof checkReads) {
    checkReads[phase]++;
    return perform(read, 'read');
  }
  // The host, not the selector, resolves each target independently. A
  // complete result is usable only through its own approved predicates.
  function verifyAll(rules: Confirmation[], observation: Observation) {
    for (const rule of rules) {
      const state = matches(rule, observation);
      if (state !== true) return state === false ? 'different' : 'unknown';
    }
    return;
  }
  async function change({call, rule}: Change, grant: Writer): Promise<Outcome | undefined> {
    discardPages();
    changes.add(key(call));
    checks.push(rule);
    const initial = await inspect(rule.read, 'before');
    if (checks.length === 1) {
      // These later targets requested exactly this read. Each still has
      // its own host predicate and needs a fresh check when its turn comes.
      for (const probe of firstProbes) {
        preparationAtFirst++;
        if (typeof matches(probe, initial) !== 'boolean') {
          failedCheck = 'prepare';
          return 'unknown';
        }
      }
    }
    if (shared && drafts.length > 1) {
      // The first live check also probes every later target. At no point
      // can that observation substitute for a later precondition.
      if (drafts.slice(checks.length).some(d => typeof matches(d.rule, initial) !== 'boolean')) {
        failedCheck = 'prepare';
        return 'unknown';
      }
      const prior = verifyAll(checks.slice(0, -1), initial);
      if (prior) {
        failedCheck = 'before';
        return prior;
      }
    }
    const before = matches(rule, initial);
    if (before === true && rule.mode === 'ensure') {
      activity.already++;
      return;
    }
    if (typeof before !== 'boolean') {
      failedCheck = 'before';
      return 'unknown';
    }
    const ticket = randomUUID();
    const from = performance.now();
    const result = await perform(call, 'change', ticket);
    const to = performance.now();
    const found = proven(grant, ticket, rule.target, call, from, to);
    if (found) activity.attributed++;
    reads.clear();
    const updated = await inspect(rule.read, 'after');
    const after = matches(rule, updated);
    if (!result.ok || !found || after !== true) failedCheck = 'after';
    if (!result.ok) return 'unknown';
    if (!found) return 'unattributed';
    if (after !== true) return after === false ? 'different' : 'unknown';
    activity.confirmed++;
    if (shared && checks.length > 1) {
      const prior = verifyAll(checks.slice(0, -1), updated);
      if (prior) {
        failedCheck = 'after';
        return prior;
      }
    }
    return;
  }
  // Probe later targets before the first mutation. An earlier exact read
  // can establish feasibility, never freshness at the time of a change.
  async function prepareReads() {
    const probes = new Map<string, Confirmation>();
    const first = key(drafts[0].rule.read);
    const known = new Map<string, Observation>();
    for (const event of events) if (event.kind === 'read') known.set(key(event.call), event.result);
    for (const {rule} of drafts.slice(1)) {
      const id = key(rule.read);
      const prior = known.get(id);
      if (prior && typeof matches(rule, prior) !== 'boolean') {
        failedCheck = 'prepare';
        return finish('unknown');
      }
      if (!prior) {
        if (id === first) firstProbes.push(rule);
        else probes.set(id, rule);
      }
    }
    const required = minimum().calls + probes.size;
    const available = max.calls - activity.calls;
    if (required > available)
      return finish('infeasible', {kind: 'calls', required, available}, undefined, {
        ...demandFor(goal!.changes, pending(), 0, false),
        preparation: probes.size
      });
    for (const [id, rule] of probes) {
      preparationReads++;
      known.set(id, await perform(rule.read, 'read'));
      if (drafts.slice(1).some(d => key(d.rule.read) === id && typeof matches(d.rule, known.get(id)!) !== 'boolean')) {
        failedCheck = 'prepare';
        return finish('unknown');
      }
    }
    return;
  }
  async function commit(grant: Writer) {
    if (shared) {
      const targets = new Set(drafts.map(d => d.rule.target.trim()));
      const read = key(drafts[0].rule.read);
      if (targets.size !== drafts.length || drafts.some(d => key(d.rule.read) !== read)) return finish('denied');
    } else {
      const stopped = await prepareReads();
      if (stopped) return stopped;
    }
    for (const {call, rule: prior} of drafts) {
      const rule = resolveCheck(call, grant, allowed, routes, 'execute');
      if (!rule || prior.target !== rule.target || prior.mode !== rule.mode || key(prior.read) !== key(rule.read))
        return finish('denied');
      const stopped = await change({call, rule}, grant);
      if (stopped) return finish(stopped);
      checkedAt = activity.calls;
      used.add(call.name);
    }
    drafts.length = 0;
    return;
  }
  // A complete snapshot satisfies at most one pending read. Grouping
  // multiple observations must also respect distinct mandatory tools.
  function pageBudget(group: OperationEvent[], turns: number, preparation = 0) {
    const count = group.reduce((sum, e) => sum + e.more!.pages, 0);
    const names = new Set(group.map(e => e.call.name));
    const required = missing().filter(id => allowed.get(id) === 'read');
    const mandatory = required.filter(id => names.has(id)).length;
    const reads = Math.max(goal!.reads - activity.reads - group.length, required.length - mandatory);
    const information = reads + remaining('describe');
    const rest = minimumFor(goal!.changes, pending(), information, false, shared);
    const issue = shortage(
      {calls: count + rest.calls + preparation, turns: Math.ceil(count / 3) + rest.turns, changes: pending()},
      {calls: max.calls - activity.calls, turns, changes: max.changes - activity.changes}
    );
    return {count, information, issue, mandatory, reads};
  }
  function selectTails(first: number) {
    if (
      (autoPage !== 'required' && autoPage !== 'batch' && autoPage !== 'packed') ||
      !readPage ||
      checks.length ||
      drafts.length ||
      !neededReads()
    )
      return;
    const options = tailOptions(first);
    // Leave room for all later targets, even if matching reads might
    // eventually reduce their preparation cost.
    const probes = writer?.preflight === 'all' ? Math.max(0, pending() - 1) : 0;
    return options
      .map(group => ({group, ...pageBudget(group, max.turns - activity.turns, probes)}))
      .filter(
        ({group, count, reads, issue}) =>
          !issue && (group.length === 1 || count <= 3) && neededReads() - reads === group.length
      )
      .sort((a, b) => b.mandatory - a.mandatory || b.group.length - a.group.length || a.count - b.count)[0]?.group;
  }
  // Only a new, wholly optional batch of two or three independent
  // reads. Do not infer which subset matters, or spend a turn on behalf
  // of an older request. A partial fit leaves the choice to the caller.
  function additionalTails(first: number, requested: number) {
    const group = events.slice(first);
    if (
      group.length !== requested ||
      group.length < 2 ||
      pages.size !== group.length ||
      group.some(e => e.kind !== 'read' || !e.more || !pages.has(e))
    )
      return;
    const {count, issue} = pageBudget(group, max.turns - activity.turns);
    return !issue && count <= 3 ? group : undefined;
  }
  function tailOptions(first: number) {
    // At most three independent reads in the latest batch, hence at
    // most seven nonempty subsets. Never mix batches or group changes.
    const options: OperationEvent[][] = [];
    for (const event of events.slice(first)) {
      if (!event.more || !pages.has(event)) continue;
      if (autoPage === 'packed' && goal?.changes === 0) options.push(...options.map(group => [...group, event]));
      options.push([event]);
    }
    return options;
  }
  function pageGroups(first: number) {
    if (autoPage !== 'packed' || goal?.changes !== 0 || neededReads() || missing().length) return;
    const result = tailOptions(first).flatMap(group => {
      if (group.length < 2) return [];
      const {count, issue} = pageBudget(group, max.turns - activity.turns + 1);
      if (issue || count > 3) return [];
      return [{indices: group.map(e => events.indexOf(e) + 1), pages: count}];
    });
    return result.length ? result : undefined;
  }
  // Each observation keeps its own cursor, budget charge and completion.
  async function fetchTail(entry: OperationEvent, readPage: NonNullable<LocalProgram['readPage']>) {
    const cursor = pages.get(entry)!;
    const size = Math.min(entry.more!.pages, 3);
    for (let i = 0; i < size; i++) {
      signal.throwIfAborted();
      activity.calls++;
      pageCalls++;
      let ok = false;
      try {
        ok = cursor.accept(await readPage(cursor.request(), signal));
      } catch {
        // Never repeat a failed page, even if the host lost its reply.
      }
      signal.throwIfAborted();
      if (!ok) {
        activity.failures++;
        pages.delete(entry);
        delete entry.more;
        break;
      }
      if (entry.result.ok && !entry.result.truncated) {
        pages.delete(entry);
        if (entry.result.data.trim()) {
          used.add(entry.call.name);
          activity.reads++;
          pagedReads++;
        }
      }
    }
  }
  // Tell the selector which tails cannot fit even before any optional
  // probes. Do not consume the cursor or persist a temporary shortfall.
  function decisionEvents() {
    const visible = structuredClone(events);
    for (const event of visible) {
      if (!event.more || !goal) continue;
      const {issue} = pageBudget([event], max.turns - activity.turns + 1);
      if (issue) event.more.shortfall = issue;
    }
    return visible;
  }
  let tails: OperationEvent[] | undefined;
  let batchStart = 0;
  const recovered: ReadingPosition[] = [];
  let stagnant = 0;
  while (activity.turns < max.turns) {
    signal.throwIfAborted();
    const previous = activity.calls;
    activity.turns++;
    // Drive exactly the same validated 'more' action. Each batch of up
    // to three pages consumes a turn even when no model is called.
    const tail = tails?.[0];
    const groups = tail ? undefined : pageGroups(batchStart);
    const value: Choice = tail?.more
      ? {kind: 'more', index: events.indexOf(tail) + 1, from: tail.more.from}
      : await choose(
          {
            ...activity,
            ...(groups ? {pageGroups: structuredClone(groups)} : {}),
            ...(referenceTime ? {referenceTime} : {}),
            ...(review ? {review: structuredClone(review)} : {}),
            ...(openingFailure ? {openingFailure} : {}),
            ...(correction?.turn === activity.turns
              ? {readCorrection: correction.reason, ...(correction.extended ? {extensionKept: true as const} : {})}
              : {}),
            ...(goal ? {goal: structuredClone(goal), minimum: minimum()} : {}),
            ...(goal?.changes ? {reservation: reservation()} : {}),
            remaining: max.calls - activity.calls,
            availableReads: Math.max(0, available()),
            ...(drafts.length ? {prepared: drafts.map(d => ({...d.call}))} : {}),
            pendingChanges: unproposed(),
            pendingReads: neededReads(),
            pendingRequired: missing(),
            events: decisionEvents()
          },
          signal
        );
    signal.throwIfAborted();
    const parsed = choice.safeParse(value);
    if (!parsed.success) return finish('invalid');
    const step = parsed.data;
    review = undefined;
    // Even a custom chooser cannot dispatch another operation or complete
    // without sources when the only remaining turn was reserved for closing.
    if (
      correction?.closing &&
      !((step.kind === 'blocked' && !step.plan) || (step.kind === 'ready' && step.sources?.length))
    )
      return finish('blocked', undefined, 'invalid');
    if (step.kind === 'reconsiderRead') {
      const left = max.turns - activity.turns;
      if (!allowCorrection || correction || !goal || goal.changes || !activity.reads)
        return finish('blocked', undefined, 'invalid');
      if (step.reason === 'proposal' && (!allowDiscard || step.extend)) return finish('blocked', undefined, 'invalid');
      if (step.extend) {
        if (!keepRequired || !extendGoal(step.extend)) return finish('blocked', undefined, 'invalid');
        // No credit for the discarded batch. The repair and the final
        // choice must both fit in the decisions that actually remain.
        const issue = checkPlan();
        if (issue) return finish('infeasible', issue);
      }
      const closing = allowClosing && !step.extend && left === 1 && !neededReads() && !missing().length;
      if (
        (!step.extend && !neededReads() && (!allowFollowup || missing().length > 0)) ||
        activity.calls >= max.calls ||
        left < Math.max(closing ? 1 : 2, minimum().turns)
      )
        return finish('blocked', undefined, 'invalid');
      correction = {reason: step.reason, turn: activity.turns + 1, closing, extended: !!step.extend};
      continue;
    }
    if (step.kind === 'reconsider') {
      // The failed decision has already consumed a turn. Only a fresh
      // opening can follow, with room to act and make a final decision.
      if (goal || activity.calls || activity.turns !== 1) return finish('blocked', undefined, 'invalid');
      openingFailure = step.reason;
      if (max.turns - activity.turns < 2) return finish('blocked', undefined, 'invalid');
      continue;
    }
    if (step.kind === 'plan') {
      // The short opening never authorizes a change. Its separate proposal
      // and inspection must fit in the remaining decisions.
      if (goal || activity.calls || !step.plan.changes || step.plan.reads) return finish('invalid');
      goal = step.plan;
      const issue = checkPlan();
      if (issue) return finish('infeasible', issue);
      continue;
    }
    if (step.kind === 'blocked') {
      if (step.plan && goal) return finish('invalid');
      if (step.readConcern) {
        if (
          !assessReads ||
          step.plan ||
          step.openingConcern ||
          step.decision !== 'declined' ||
          goal?.changes !== 0 ||
          !events.some(e => e.kind === 'read')
        )
          return finish('invalid');
        readConcern = step.readConcern;
      }
      if (step.openingConcern) {
        if (!step.plan || step.decision !== 'declined') return finish('invalid');
        openingConcern = step.openingConcern;
      }
      // A selector's refusal does not establish that a tool is absent.
      // Check only a newly declared plan against the actual host limits.
      if (step.plan) goal = step.plan;
      return finish('blocked', step.plan ? checkPlan(true) : undefined, step.decision);
    }
    if (
      drafts.length &&
      (step.kind !== 'next' ||
        step.extend ||
        step.actions.length !== 1 ||
        allowed.get(step.actions[0].name) !== 'change')
    )
      return finish('incomplete');
    if (step.kind === 'more') {
      const event = events[step.index - 1];
      if (!goal || !readPage || !event?.more || event.more.from !== step.from) return finish('denied');
      const group = tails ?? [event];
      if (step.also) {
        // The proposal can select a displayed group, never authorize it.
        // Check every index and offset before requesting even the first page.
        if (tails || !matchesPageGroup(groups, [step.index, ...step.also.map(p => p.index)])) return finish('denied');
        for (const {index, from} of step.also) {
          const entry = events[index - 1];
          if (entry?.more?.from !== from) return finish('denied');
          group.push(entry);
        }
      }
      if (group.some(e => !e.more || !pages.has(e))) return finish('denied');
      const {count, information, issue} = pageBudget(group, max.turns - activity.turns + 1);
      if (group.length > 1 && (goal.changes || count > 3 || autoPage !== 'packed')) return finish('denied');
      if (issue)
        return finish('infeasible', issue, undefined, {
          ...demandFor(goal.changes, pending(), information, false, shared),
          pages: count
        });
      if (tails) {
        automaticPageTurns++;
        if (!neededReads()) additionalPageTurns++;
      }
      const visible = tails ? [...recovered] : [];
      let advance = false;
      for (const entry of group) {
        if (entry === group[1]) {
          if (tails) packedPageTurns++;
          else manualPageGroups++;
        }
        await fetchTail(entry, readPage);
        const position =
          entry.result.ok && entry.result.data.trim()
            ? {index: events.indexOf(entry) + 1, offset: Array.from(entry.result.data).length - 1}
            : undefined;
        if (position) visible.push(position);
        if (entry.more) break; // A single long tail continues next turn.
        // Stop immediately on a broken or empty page. No other cursor
        // may substitute for this observation.
        advance = false;
        if (!position || !entry.result.ok || entry.result.truncated || autoPage === 'required') break;
        if (tails) {
          recovered.push(position);
          advance = true;
        }
      }
      const after = checkPlan();
      if (after) return finish('infeasible', after);
      if (visible.length) review = visible;
      if (!event.more) tails = advance ? selectTails(batchStart) : undefined;
      stagnant = 0;
      continue;
    }
    if (step.kind === 'review') {
      if (!goal) return finish('invalid');
      const issue = checkPlan();
      if (issue) return finish('infeasible', issue);
      review = positions(events, step.focus);
      if (!review) return finish('invalid');
      // One decision, no new evidence or permission. Do not keep the
      // search terms in any event or receipt.
      const fingerprint = JSON.stringify(
        review.map(({index, offset}, i) => JSON.stringify([index, offset ?? step.focus[i]])).sort()
      );
      if (reviewed.has(fingerprint)) return finish('stalled');
      reviewed.add(fingerprint);
      continue;
    }
    if (step.kind === 'ready') {
      if (!goal || pending() || activity.reads < goal.reads || goal.required.some(id => !used.has(id)))
        return finish('incomplete');
      if (step.sources) {
        if (goal.changes) return finish('invalid');
        const references = selectedRanges(events, step.sources, step.focus ?? []);
        if (!references) return finish('incomplete');
        for (const [index, selection] of references) events[index - 1].selection = selection;
        return finish('observed');
      }
      const selected = positions(events, step.focus ?? []);
      if (
        !selected ||
        selected.some(({index, offset}) => {
          const entry = events[index - 1].result;
          return offset === null || !entry.ok || entry.truncated;
        })
      )
        return finish('incomplete');
      const stale = checkedAt === activity.calls ? checks.slice(0, -1) : checks;
      const groups = shared && checks.length > 1 ? [checks] : stale.map(rule => [rule]);
      for (const group of groups) {
        const invalid = verifyAll(group, await inspect(group[0].read, 'final'));
        if (invalid) {
          failedCheck = 'final';
          return finish(invalid);
        }
      }
      for (const {index, offset} of selected) {
        const entry = events[index - 1];
        if (entry.focus === undefined) entry.focus = offset!;
        else (entry.additionalFocus ??= []).push(offset!);
      }
      return finish(!goal.changes ? 'observed' : activity.confirmed ? 'confirmed' : 'already');
    }
    if (step.kind !== 'next' || (goal && step.plan)) return finish('invalid');
    if (!goal) {
      if (!step.plan || step.extend) return finish('invalid');
      goal = step.plan;
    } else if (step.extend) {
      // Replanning can require more information before a change. It may
      // never overwrite a commitment, widen the grant or replay an effect.
      if (step.actions.some(a => allowed.get(a.name) === 'change') || !extendGoal(step.extend))
        return finish('invalid');
    }
    const batch = step.actions.map(normalize);
    const issue = checkPlan(true, step.plan ? batch : undefined);
    if (issue) return finish('infeasible', issue);
    if (activity.turns === max.turns) return finish('limit');
    if (batch.some(x => !x || !allowed.has(x.name))) return finish('denied');
    if (batch.length > 1 && batch.some(x => x && allowed.get(x.name) === 'change')) return finish('denied');
    const first = events.length;
    const finishTogether =
      additionalPages === 'together' &&
      autoPage === 'packed' &&
      !goal.changes &&
      !neededReads() &&
      !missing().length &&
      !pages.size &&
      !step.extend;
    for (const request of batch) {
      if (!request) return finish('invalid');
      const kind = allowed.get(request.name)!;
      const id = key(request);
      if (kind === 'change') {
        if (
          !unproposed() ||
          !writer ||
          changes.has(id) ||
          drafts.some(d => key(d.call) === id) ||
          (routes && !goal.required.includes(request.name))
        )
          return finish('denied');
        if (neededReads() || remaining('describe') || remaining('change', request.name) > unproposed() - 1)
          return finish('incomplete');
        if (room() < 0 || activity.changes >= max.changes || unproposed() > max.turns - activity.turns)
          return finish('limit');
        const stage = !!writer.preflight && goal.changes > 1;
        const rule = resolveCheck(request, writer, allowed, routes, stage ? 'prepare' : undefined);
        if (!rule) return finish('denied');
        if (stage) {
          discardPages();
          drafts.push({call: request, rule});
          prepared++;
          if (!unproposed()) {
            const result = await commit(writer);
            if (result) return result;
          }
        } else {
          const stopped = await change({call: request, rule}, writer);
          if (stopped) return finish(stopped);
          checkedAt = activity.calls;
          used.add(request.name);
        }
      } else {
        if (reads.has(id)) {
          activity.repeated++;
          continue;
        }
        if (
          available() - 1 < neededReads(request.name) + remaining('describe', request.name) ||
          pending() >= max.turns - activity.turns
        ) {
          activity.limited++;
          continue;
        }
        reads.add(id);
        const result = await perform(request, kind);
        if (result.ok && !result.truncated && result.data.trim()) {
          used.add(request.name);
          if (kind === 'read') activity.reads++;
        }
      }
    }
    // Avoid another paid decision once even an optimal remaining sequence
    // could not meet the immutable requirements.
    const after = checkPlan();
    if (after) return finish('infeasible', after);
    recovered.length = 0;
    batchStart = first;
    tails = finishTogether ? additionalTails(first, batch.length) : selectTails(first);
    stagnant = !drafts.length && activity.calls === previous ? stagnant + 1 : 0;
    if (stagnant >= 2) return finish('stalled');
  }
  return finish('limit');
}
