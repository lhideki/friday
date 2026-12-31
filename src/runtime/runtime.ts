import {reviewResources, timeReview} from './resources.ts';
import {consultRouter} from '../agents/router.ts';
import {officerPending} from '../agents/officers.ts';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {observe} from '../agents/observer.ts';
import type {
  Artifacts,
  Attachment,
  BudgetAudit,
  EventDetail,
  Instruction,
  MissionInput,
  Plan,
  ResumeReview,
  ReviewInput,
  Run,
  RunEvent,
  RuntimeOptions,
  Snapshot,
  Usage
} from '../contracts/index.ts';
import {route} from '../fleet/dispatch.ts';
import {targeted} from '../fleet/formation.ts';
import {strategyBrief} from '../fleet/strategy-brief.ts';
import {hasLegacyAssignment, taxonomy} from '../fleet/taxonomy.ts';
import {AgentFleet} from '../models/ai-agents.ts';
import {Observations} from '../persistence/observations.ts';
import {RunStore, terminal} from '../persistence/run-store.ts';
import {clean, prepareAttachments} from '../planning/attachments.ts';
import {compareStrategies} from '../planning/estimation.ts';
import {missionLimit, revisedMission} from '../planning/mission.ts';
import {plan} from '../planning/planner.ts';
import {reportAt} from '../reporting/reporter.ts';
import {admit, pendingJoin} from './admission.ts';
import {draftScope, planningReceipt} from './consultations.ts';
import {workBudget} from '../shared/question-ledger.ts';
import {evaluate} from './evaluation.ts';
import {releaseUnsent} from './inference.ts';
import {finishRefinement} from './refinement.ts';
import {applyChanges, checkSteeredRoles, checkToolChange, offerResearch, resumeReview} from './replan.ts';
import {advance, recoverUnsent} from './scheduler.ts';
import {LiveTraceBuffer} from './live-trace.ts';
import {bindLocal, localConflict, type LocalGrant} from './local-operations.ts';
import {createRun} from './state.ts';

export class Runtime {
  readonly store: RunStore;
  readonly #ephemeral: boolean;
  readonly active = new Map<string, Run>();
  readonly aborters = new Map<string, AbortController>();
  // A question can span several batches or be sent while the run is paused.
  readonly questionAborters = new Map<string, AbortController>();
  readonly agents = new AgentFleet();
  readonly traces = new LiveTraceBuffer();
  liveTrace = false;
  readonly observations: Observations;
  readonly provider: RuntimeOptions['provider'];
  readonly pace: number;
  readonly runner: RuntimeOptions['runner'];
  readonly inspectUser: RuntimeOptions['inspectUser'];

  get db() {
    return this.store.db;
  }

  constructor({
    dir = '.friday',
    provider,
    pace = 0,
    runner,
    inspectUser,
    metrics,
    recover = true
  }: RuntimeOptions = {}) {
    this.#ephemeral = dir === ':memory:' && (!metrics || metrics === ':memory:');
    this.store = new RunStore(dir, this.active);
    this.provider = provider;
    this.observations = new Observations(metrics ?? (dir === ':memory:' ? dir : dir + '/observations.sqlite'));
    this.pace = pace;
    this.runner = runner;
    this.inspectUser = inspectUser;
    // A CLI request for one paused mission must not recover other sessions.
    if (!recover) return;
    for (const s of this.store.interrupted()) {
      if (!terminal.includes(s.status) && s.status !== 'paused') {
        s.clock = 0;
        recoverUnsent(this, s);
        s.running = [];
        releaseUnsent(s);
        s.pool = {};
        s.status = (s.inflight?.length || s.reserved) && s.plan.catalog.live ? 'blocked' : 'paused';
        if (s.status === 'paused') s.reserved = 0;
        this.record(
          s,
          'recovery',
          s.status === 'blocked' ? '未精算の呼び出しがあります。再送を保留しました。' : '前回の中断点から再開できます。'
        );
      }
    }
  }
  list(all = false) {
    return this.store.list(all);
  }
  state(id: string) {
    return this.store.state(id);
  }
  deleteRun(id: string) {
    this.store.deleteRun(id);
    this.traces.delete(id);
  }
  deleteRuns(ids: string[]) {
    this.store.deleteRuns(ids);
    for (const id of ids) this.traces.delete(id);
  }
  read(id: string, after = 0): Snapshot {
    return this.store.read(id, after);
  }
  report(id: string, at?: number) {
    return this.store.report(id, at);
  }
  textFiles(id: string, rev: number, iteration: number) {
    return this.store.files(id, rev, iteration, true);
  }
  files(id: string, rev: number, iteration: number) {
    return this.store.files(id, rev, iteration);
  }
  inputs(id: string) {
    return this.store.inputs(id);
  }

  record(
    s: Run,
    type: string,
    text: string,
    extra: EventDetail = {},
    files: Artifacts = {},
    attachments: Attachment[] = [],
    scope?: string
  ) {
    if (terminal.includes(s.status)) {
      s.pool = {};
      s.running = [];
      delete s.artifactFacts;
      delete s.criteriaFacts;
      delete s.finalReview?.candidate;
      releaseUnsent(s);
    }
    const now = Date.now();
    if (s.clock) s.ms += now - s.clock;
    s.clock = s.status === 'running' || s.status === 'pausing' ? now : 0;
    const seq = ++s.seq;
    const event: RunEvent = {
      run_id: s.id,
      event_id: s.id + '-' + seq,
      seq,
      time: now,
      ms: s.ms,
      rev: s.rev,
      iteration: s.iteration,
      type,
      text,
      status: s.status,
      reserved: s.reserved,
      total: s.cost,
      inputTotal: s.input,
      outputTotal: s.output,
      files: Object.keys(files),
      ...(s.questionUsage ? {questionCost: s.questionUsage.spent, questionHeld: s.questionUsage.held} : {}),
      ...extra
    };
    route(s, event);
    const report = reportAt(s, event);
    if (report) {
      event.report = report;
      s.report = report;
    }
    try {
      this.store.save(s, event, files, attachments, scope);
    } catch (error) {
      s.seq--;
      throw error;
    }
  }
  // All structures in a comparison share the same material, model catalogue
  // and historical measurements. Execution only rebuilds the selected plan.
  planningContext(config: MissionInput, attachments: Attachment[]) {
    const live = config.live ?? Boolean(this.provider?.complete);
    if (typeof live !== 'boolean') throw Error('実行モードが不正です');
    if (live && !this.provider?.complete) throw Error('実モデルが未設定です');
    const planning = live ? planningReceipt(this.db, config) : undefined;
    if (
      attachments.length &&
      (config.mission === undefined || (typeof config.mission === 'string' && !config.mission.trim()))
    )
      config = {...config, mission: '添付資料の要件を満たしてください。'};
    if (typeof config.mission === 'string') config = {...config, mission: clean(config.mission)};
    const catalog = live ? this.provider!.catalog : taxonomy.catalog;
    const history = this.observations.history(catalog);
    return (strategy = config.strategy) =>
      plan(
        {
          ...config,
          strategy,
          keepSingle: false,
          planning,
          approvedOfficers: undefined,
          managerResearch: undefined,
          attachments,
          instructions: []
        },
        taxonomy.agents,
        catalog,
        {prepare: true},
        history
      );
  }
  preview(config: MissionInput = {}, attachments: Attachment[] = prepareAttachments(config.attachments)) {
    return this.planningContext(config, attachments)();
  }
  estimate(config?: MissionInput): Promise<Plan>;
  estimate(config: MissionInput, cancelled: (() => boolean) | undefined): Promise<Plan | undefined>;
  async estimate(config: MissionInput = {}, cancelled?: () => boolean) {
    const attachments = prepareAttachments(config.attachments);
    const build = this.planningContext(config, attachments);
    const selected = build();
    if (config.mode === 'single') return selected;
    return compareStrategies(selected, build, attachments, cancelled);
  }
  start(config: MissionInput = {}): string {
    return this.#start(config);
  }
  // For a trusted local host before it makes a paid estimate. No result is
  // cached or reused as permission when the final plan is launched.
  localBlocker(config: MissionInput, grant: LocalGrant) {
    if (!this.#ephemeral || this.liveTrace) return 'environment' as const;
    return localConflict(this.preview(config), grant);
  }
  startLocal(config: MissionInput, grant: LocalGrant): string {
    if (!this.#ephemeral || this.liveTrace || !grant)
      throw Error('ローカル操作には記録の転送を伴わない一時環境が必要です。');
    return this.#start(config, grant);
  }
  #start(config: MissionInput, grant?: LocalGrant): string {
    const attachments = prepareAttachments(config.attachments);
    const p = this.preview(config, attachments);
    const s = createRun(p, randomUUID(), Date.now());
    if (grant) bindLocal(s, grant);
    const prior = p.config.planning;
    if (prior) {
      if (prior.spent > p.config.budget) throw Error('この下書きの推定費が設定した上限を超えています。');
      s.cost = prior.spent;
      s.spending.planning = prior.spent;
      s.byApi = {};
      for (const usage of prior.usage) {
        s.input += usage.input;
        s.output += usage.output;
        const row = (s.byApi[usage.api] ??= {count: 0, input: 0, output: 0, cost: 0});
        row.count++;
        for (const key of ['input', 'output', 'cost'] as const) row[key] += usage[key];
      }
    }
    this.record(
      s,
      'plan',
      p.issues.join(' / ') || p.reason,
      {definition: p},
      {},
      attachments,
      prior && draftScope(config.draftId)
    );
    if (s.status === 'running') this.launch(s);
    return s.id;
  }
  launch(s: Run) {
    this.active.set(s.id, s);
    this.loop(s)
      .catch(error => {
        if (!terminal.includes(s.status)) {
          s.status = 'failed';
          this.record(s, 'error', '実行環境を確認してください (' + error.name + ')');
        }
      })
      .finally(() => {
        this.active.delete(s.id);
        this.agents.release(s.id);
      });
  }
  settling(id: string) {
    return this.active.get(id)?.status === 'cancelled' || !!this.questionAborters.get(id)?.signal.aborted;
  }
  async wait(id: string) {
    while (this.active.has(id) || this.settling(id)) await sleep(20);
    return this.state(id);
  }
  control(id: string, action: string, message = '', target = 'fleet', approval?: Partial<ResumeReview>) {
    const s = this.active.get(id) || this.state(id);
    if (terminal.includes(s.status)) throw Error('終了済みです');
    if (s.localOperations && action !== 'cancel') throw Error('ローカル操作の実行条件は変更できません。');
    if (['resume', 'declineResearch'].includes(action) && s.status === 'paused' && !this.active.has(id)) {
      if (s.plan.delivery?.format === 'app' && s.plan.delivery.kind !== 'artifact')
        throw Error('旧方式のアプリは再開できません。履歴を残したまま、新しい実行を開始してください。');
      if (s.plan.catalog.live) {
        const {catalog, tasks, officers = []} = s.plan;
        const current = this.provider?.catalog;
        // A saved generation or decision must still match the exact key
        // availability and terms, including officers not yet consulted.
        const bindings = new Set([
          ...tasks
            .filter(t => t.quality)
            .flatMap(t => [t.model, t.models?.generation?.model, t.models?.decision?.model]),
          ...officers
            .filter(o => officerPending(s, o) || (s.plan.config.finalReview && (o.reading || o.role === 'Reporter')))
            .flatMap(o => o.calls.map(c => c.model))
        ]);
        if (
          !current ||
          current.source !== catalog.source ||
          current.version !== catalog.version ||
          [...bindings].some(
            id =>
              id &&
              !current.models.some(
                m => m.id === id && JSON.stringify(m) === JSON.stringify(catalog.models.find(x => x.id === id))
              )
          )
        )
          throw Error('接続先またはモデル設定が変わっています');
      }
      if (action === 'declineResearch') {
        const [proposal] = s.pending;
        if (
          s.pending.length !== 1 ||
          proposal.origin !== 'manager' ||
          proposal.event_id !== s.fleetAssessment?.event_id ||
          approval?.seq !== s.seq
        )
          throw Error('調査の提案または未反映の指示が変わりました。');
        s.pending = [];
        this.record(s, 'undo', '追加調査を見送り、元の編成を維持します。', {
          actor: 'user',
          target: 'fleet',
          proposal: proposal.event_id
        });
      }
      if (s.pending.length && hasLegacyAssignment(s.plan))
        throw Error(
          '現在の生成候補にないモデルが含まれます。未反映の指示を取り消すと、確認済みの割り当てで再開できます。'
        );
      const review = resumeReview(this, s);
      if (review) {
        if (review.reserve > review.remaining) throw Error('再検索の予約額が残予算を超えます');
        if (
          approval?.seq !== s.seq ||
          approval?.additional !== review.additional ||
          approval?.estimate !== review.estimate ||
          (review.manager &&
            (approval.manager?.event_id !== review.manager.event_id || approval.reserve !== review.reserve))
        )
          throw Error('追加の Web 検索と費用を確認してください');
        s.searchLimit = (s.searchLimit ?? 0) + review.additional;
      }
      s.status = 'running';
      this.record(
        s,
        'resume',
        review ? 'Web 検索を ' + review.additional + ' 回追加して再開しました。' : '利用者の操作で再開しました。',
        review ? {approval: review} : {}
      );
      this.launch(s);
      return;
    }
    if (action === 'pause' && s.status === 'running') s.status = 'pausing';
    else if (action === 'cancel') s.status = 'cancelled';
    else if (action === 'undo' && s.status === 'paused' && s.pending.length) {
      const last = s.pending.pop();
      this.record(s, 'undo', '未反映の指示を取り消しました。', {actor: 'user', target: last?.target ?? 'fleet'});
      return;
    } else if (
      action === 'steer' &&
      typeof message === 'string' &&
      message.trim() &&
      message.length <= 300 &&
      (target === 'fleet' || s.plan.tasks.some(t => targeted(t, target)))
    ) {
      const next: Instruction = {target, message: clean(message.trim())};
      checkToolChange(s.plan, target, next.message);
      const pending: Instruction[] = [...s.pending, ...(s.instructions ?? []), next];
      const global = pending
        .filter(i => i.origin !== 'manager' && (!i.target || i.target === 'fleet'))
        .map(i => (typeof i === 'string' ? i : i.message));
      const local = pending.filter(i => i.target && i.target !== 'fleet').map(i => i.message);
      if (revisedMission(s.plan.config.mission, global).length + local.join('\n').length > missionLimit)
        throw Error('追加指示が長すぎます');
      checkSteeredRoles(this, s, next);
      s.pending.push(next);
    } else throw Error('操作または実行状態が不正です');
    if (action === 'cancel' && !s.plan.catalog.live) s.reserved = 0;
    this.record(
      s,
      action,
      action === 'steer'
        ? s.pending.at(-1)!.message
        : action === 'pause'
          ? '進行中の作業が完了したところで停止します。'
          : '実行を中止し、未完了の作業を保持します。',
      {actor: 'user', target, remaining: s.plan.tasks.filter(t => !s.done.includes(t.id)).map(t => t.id)}
    );
    if (action === 'cancel') {
      this.aborters.get(id)?.abort();
      this.questionAborters.get(id)?.abort();
    }
  }
  close() {
    this.traces.clear();
    this.agents.clear();
    this.observations.close();
    this.db.close();
  }

  brief(s: Run) {
    const profile = s.plan.observer ?? strategyBrief(s.plan);
    if (s.briefRev === s.rev && JSON.stringify(s.briefing) === JSON.stringify(profile)) return;
    s.briefing = profile;
    s.briefRev = s.rev;
    s.briefEvent = s.id + '-' + (s.seq + 1);
    this.record(s, 'observer_brief', profile.name + ' · ' + profile.topology + ' · ' + profile.focus.join(' / '), {
      agent: 'observer',
      profile
    });
  }

  advise(s: Run, input: ReviewInput, audit?: BudgetAudit) {
    const advice = observe(s, input);
    if (audit) {
      const request = reviewResources(s, advice, audit);
      if (request) {
        advice.resources = request;
        advice.text += ' · ' + request.text;
      }
    }
    if (advice.progress) {
      // A transient schema failure must not erase the best verified version.
      if (s.repairProgress?.rev !== s.rev) s.repairProgress = {rev: s.rev};
      if (advice.phase === 'verification') delete s.repairProgress.format;
      if (advice.phase === 'verification' || advice.phase === 'format')
        s.repairProgress[advice.phase] = advice.progress;
    } else if (advice.decision === 'complete' || advice.decision === 'enhance') delete s.repairProgress;
    s.observation = advice;
    this.record(s, 'observation', advice.text, {agent: 'observer', brief: s.briefEvent, advice});
    return advice;
  }

  async loop(s: Run) {
    s.batches ??= {};
    s.avoid ??= {};
    s.running ??= [];
    // Older saved runs tracked the total only. Keep prior charges visible
    // without attributing them to a newly assigned agent.
    s.spending ??= s.cost ? {以前の実行分: s.cost} : {};
    s.searchUsed ??= 0;
    s.searchLimit ??= 0;
    const attachments = this.inputs(s.id);
    if (attachments.length !== (s.plan.attachments?.length ?? 0)) throw Error('再開に必要な添付がありません');
    while (!terminal.includes(s.status)) {
      if (s.status === 'pausing') {
        s.status = 'paused';
        this.record(s, 'paused', '新しい作業の委譲を停止しました。');
        return;
      }
      const {config} = s.plan;
      this.brief(s);
      if (Date.now() - s.clock + s.ms >= config.seconds * 1000) return this.limit(s, '時間上限');
      if (s.pending.length) {
        applyChanges(this, s, attachments);
        if (s.status === 'paused') return;
        continue;
      }
      if (!s.officerNotes?.Router && s.plan.officers?.some(o => o.role === 'Router')) {
        await consultRouter(this, s, attachments);
        continue;
      }
      if (!s.localOperations && offerResearch(this, s, attachments)) return;
      if (s.done.includes('T5')) {
        await evaluate(this, s, attachments);
        continue;
      }
      const request = pendingJoin(s);
      if (request) {
        await admit(this, s, request, attachments);
        continue;
      }
      await advance(this, s, attachments);
    }
  }

  confirmVerification(s: Run) {
    if (this.store.matchesVerification(s)) return true;
    const advice = this.advise(s, {stop: 'evidence'});
    s.status = 'failed';
    this.record(s, 'error', advice.text);
    return false;
  }

  retainVerified(s: Run, reason: string) {
    // An optional experiment must not invalidate a delivered result.
    // Unknown usage, an overrun or a cancellation still needs its own status.
    if (!s.refinement || s.reserved || s.cost > workBudget(s) || s.status === 'cancelled' || s.plan.config.finalReview)
      return false;
    finishRefinement(this, s, true, reason);
    if (!this.confirmVerification(s)) return true;
    const advice = this.advise(s, {reports: s.reports, userChecks: s.userChecks});
    if (advice.decision !== 'complete') return false;
    s.status = 'completed';
    this.record(s, 'complete', '改善前の検査に合格した成果物を確定しました。');
    return true;
  }
  limit(s: Run, reason: string) {
    releaseUnsent(s);
    if (!s.plan.catalog.live) s.reserved = 0;
    if (this.retainVerified(s, '追加の改善中に時間上限に達しました。')) return;
    const review = timeReview(this, s);
    const advice = this.advise(
      s,
      {phase: 'execution', stop: 'time', work: review?.work, buffer: review?.audit.buffer},
      review?.audit
    );
    s.status = 'limit';
    this.record(s, 'limit', advice.resources ? reason + ' · ' + advice.resources.text : reason);
  }
  // Additional programs stay within the original task's tool permissions.
  // The manager quotes the entire remaining path. The observer protects the
  // full cost of verification, review and reporting before authorizing it.
  settle(s: Run, meta: EventDetail & {model: string; api: string; instance: string}, usage: Usage, cap: number) {
    s.reserved -= cap;
    for (const k of ['input', 'output', 'cost'] as const) s[k] += usage[k];
    if (meta.model !== 'code') {
      const spending = (s.spending ??= {});
      spending[meta.instance] = (spending[meta.instance] ?? 0) + usage.cost;
      const byApi = (s.byApi ??= {});
      const row = (byApi[meta.api] ??= {count: 0, input: 0, output: 0, cost: 0});
      row.count++;
      for (const k of ['input', 'output', 'cost'] as const) row[k] += usage[k];
      const label = meta.purpose === 'decision' ? '判定' : '生成';
      this.record(s, 'usage', usage.assessment?.text ?? label + 'の使用量を計上しました。', {...meta, ...usage});
    }
  }
}
