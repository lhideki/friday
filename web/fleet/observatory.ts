import type {Member, Plan, RunEvent, Task} from '../../src/contracts/index.ts';
import {coordination} from '../../src/shared/coordination.ts';
import {apiNames, initialEstimate, replayMetrics, money as usd} from '../../src/shared/metrics.ts';
import {assignmentName, primaryRole, roleLabel} from '../../src/shared/roles.ts';
import type {Artifact, Card, Frame, Pipe, Route, Selection, StepNode} from './types.ts';

// Read-only projection of the recorded events. A transfer has the sequence
// number of its receiving event and references the exact producing event.
export const statusLabels: Record<string, string> = {
  running: '実行中',
  completed: '完了',
  pausing: '停止待ち',
  paused: '一時停止',
  limit: '上限到達',
  blocked: '保留',
  cancelled: '中止',
  failed: '失敗',
  ready: '編成案'
};

export {usd};
export const eventLabel = (e: {seq: number}) => 'E' + String(e.seq).padStart(3, '0');
export const apiLabel = (api?: string | null) => apiNames[api ?? ''] ?? '旧記録';
const names = (files: {name: string}[]) => files.map(f => f.name).join(', ');
export const fileUrl = (f: Artifact) =>
  '/apps/' + f.source.run_id + '/' + f.source.rev + '/' + f.source.iteration + '/' + encodeURIComponent(f.name);
const slot: Record<string, string> = {
  TOOLREVIEW: 'lead',
  ROUTER: 'router',
  VERIFIER: 'reviewer',
  OBSERVER: 'observer',
  REPORTER: 'reporter',
  R1: 'research1',
  R2: 'research2',
  R3: 'research3',
  T1: 'lead',
  T2: 'ui',
  T3: 'data',
  T4: 'merge',
  T5: 'reviewer',
  A1: 'advisor',
  Q1: 'review',
  X1: 'advisor',
  U1: 'usability1',
  U2: 'usability2',
  U3: 'usability3'
};
function slotFor(task: string) {
  if (/^W\d+$/.test(task)) return 'worker' + task.slice(1);
  if (/^M\d+$/.test(task)) return 'toolMaker' + task.slice(1);
  if (/^V\d+$/.test(task)) return 'toolVerifier' + task.slice(1);
  return slot[task];
}
const processLabels: Record<string, [string, string, string]> = {
  reporter: [
    'Reporter',
    'ご依頼の成果・使い方・確認結果',
    'Manager と Observer に確認し、ご依頼への回答を画像と表でまとめます。Markdown や PDF で保存できます。'
  ],
  observer: [
    'Observer',
    '構造の確認・監査・改善提案',
    '選択した編成の責務と合流条件を把握し、作業の開始条件、試験結果、残予算を監査します。'
  ],
  router: ['Router', '編成・能力照合', '必要能力・品質・単価と実績を照合し、担当ごとにモデルを決めます。'],
  output: ['Result', '成果物・完了確認', 'すべての機能試験が合格した版を成果物として確定します。']
};

function card(id: string, role: string, description: string, reason: string | undefined, task?: Task): StepNode {
  const title = role === 'Result' ? 'MISSION RESULT' : roleLabel(task ? primaryRole(task) : role);
  return {
    id,
    title,
    role,
    description,
    reason: reason ?? '',
    task,
    phase: 'waiting',
    feed: [],
    artifacts: [],
    calls: [],
    changes: [],
    input: 0,
    output: 0,
    cost: 0
  };
}

// Earlier audit files only identified an agent on each task.
export function members(plan: Pick<Plan, 'tasks'> & Partial<Pick<Plan, 'formation'>>): Member[] {
  if (plan.formation)
    return plan.formation.instances
      .filter(i => i.addressable || i.example)
      .map(i => ({...i, label: roleLabel(i.role), behavior: i.behavior ?? assignmentName(i, plan.tasks)}));
  const agents = new Map<string, Member>();
  for (const t of plan.tasks.filter(t => t.quality)) {
    const id = t.instance ?? t.agent;
    const role = primaryRole(t);
    if (!agents.has(id)) agents.set(id, {id, label: roleLabel(role), role, tasks: [], addressable: true});
    agents.get(id)!.tasks.push(t.id);
  }
  const list = [...agents.values()];
  for (const i of list) {
    const group = list.filter(a => a.role === i.role);
    i.ordinal = group.indexOf(i) + 1;
    i.count = group.length;
    i.behavior = assignmentName(i, plan.tasks);
  }
  return list;
}

function topology(plan: Plan) {
  const nodes: Record<string, StepNode> = {},
    pipes: Pipe[] = [];
  const roster = members(plan);
  nodes.observer = card('observer', ...processLabels.observer);
  if (plan.formation?.roles.includes('Reporter')) nodes.reporter = card('reporter', ...processLabels.reporter);
  function pipe(from: string, to: string, label: string | undefined, dash = false) {
    if (pipes.some(p => p.from === from && p.to === to)) return;
    pipes.push({id: from + '-' + to, from, to, label: label ?? '', dash, transfers: []});
  }
  if (!plan.tasks.length) {
    // Show a non-addressable diagram when prerequisites prevent execution.
    for (const [a, b, label] of plan.graph) {
      for (const id of [a, b]) {
        const instance = roster.find(i => i.id === id);
        const role = instance?.role ?? (id.endsWith('lead') ? 'Manager' : 'Worker');
        nodes[id] ??= {...card(id, role, '編成例 · ' + id, instance?.definition ?? plan.reason), instance};
      }
      pipe(a, b, label, true);
    }
    return {nodes, pipes};
  }
  for (const [id, labels] of Object.entries(processLabels)) if (id !== 'reporter') nodes[id] ??= card(id, ...labels);
  if (nodes.reporter) {
    pipe(plan.researchOnly || plan.resolved === 'single' ? 'router' : 'lead', 'reporter', 'Manager への確認', true);
    pipe('observer', 'reporter', 'Observer への確認', true);
  }
  for (const task of plan.tasks) {
    const id = slotFor(task.id);
    const model =
      task.tool && !task.quality
        ? 'ローカル'
        : task.id === 'T5'
          ? plan.researchOnly || task.agent === 'validator'
            ? '固定検査'
            : 'Playwright'
          : task.model || '候補なし';
    // The System 2 line owns the model name and follows the call during replay.
    const name = task.perspective || task.name;
    nodes[id] = card(id, primaryRole(task), task.quality ? name : name + ' · ' + model, task.reason, task);
    nodes[id].instance = roster.find(i => i.id === (task.instance ?? task.agent));
  }
  for (const officer of plan.officers ?? []) {
    const node = nodes[slotFor(officer.task)];
    if (!node) continue;
    node.officer = officer;
  }
  const searches = plan.tasks.filter(t => t.webSearch);
  if (plan.researchOnly) {
    nodes.output.description = plan.catalog.live ? '出典付き調査結果' : '模擬調査結果';
    nodes.output.reason = '調査結果と出典検査結果をまとめます。';
    pipe('observer', 'router', '実行条件', true);
  } else {
    if (!searches.length) pipe('observer', 'lead', '実行条件', true);
    pipe('lead', 'router', '仕様の引き渡し');
  }
  for (const t of searches) pipe(plan.researchOnly ? 'router' : 'observer', slotFor(t.id), t.perspective);
  for (const t of plan.tasks) if (t.parallelFor) pipe(slotFor(t.id), slotFor(t.parallelFor), '候補の比較');
  for (const task of plan.tasks.filter(t => t.role === 'ToolMaker' && t.join?.via)) {
    for (const id of task.join?.from ?? []) if (id !== 'T1') pipe(slotFor(id), 'lead', 'ツールの申請', true);
  }
  for (const t of plan.tasks)
    for (const dep of t.deps) {
      if (dep.startsWith('R')) {
        pipe(slotFor(dep), slotFor(t.id), '調査結果');
        continue;
      }
      const label = /^V\d+$/.test(dep)
        ? '検査結果と利用方法'
        : /^M\d+$/.test(dep)
          ? '独立検査の依頼'
          : t.role === 'ToolMaker'
            ? 'ツール作成・改善の依頼'
            : plan.resolved === 'single' && (t.quality || (t.tool && t.id !== 'T5'))
              ? '同一個体内の引き継ぎ'
              : t.tool
                ? (plan.tasks.find(prior => prior.id === dep)?.name ?? dep) + 'の結果'
                : t.prior === dep
                  ? dep === 'T3'
                    ? '所見を原稿に反映'
                    : '原稿を照合'
                  : t.role === 'UserReviewer'
                    ? plan.delivery?.format === 'text'
                      ? '読み手の視点で確認'
                      : '操作確認の依頼'
                    : dep.startsWith('U')
                      ? '利用者視点の評価'
                      : t.id === 'Q1'
                        ? '独立査読の依頼'
                        : {
                            T1: '仕様の委譲',
                            T2:
                              t.id === 'T3'
                                ? '順次実行'
                                : plan.delivery?.format === 'text'
                                  ? '原稿を統合'
                                  : '成果物の引き渡し',
                            T3: plan.delivery?.format === 'text' ? '分析を統合' : '受入手順の引き渡し',
                            T4: '検証依頼',
                            A1: '助言',
                            Q1: '査読結果'
                          }[dep];
      pipe(dep === 'T1' && t.role !== 'ToolMaker' ? 'router' : slotFor(dep), slotFor(t.id), label);
    }
  if (!plan.researchOnly) {
    pipe('reviewer', 'observer', '検査結果の再確認', true);
    pipe('merge', 'output', '成果物確定');
  }
  pipe('reviewer', 'output', '試験結果', true);
  return {nodes, pipes};
}

export function activity(e: RunEvent) {
  // A retry has targets, not a Router call. Old records have no agent or
  // task on this event. Resolve them using the same targets as new runs.
  if (e.type === 'retry') {
    const target = e.targets?.length === 1 ? e.targets[0] : undefined;
    return {
      id: (target && slotFor(target)) || 'observer',
      action: e.phase === 'enhancement' || e.recommendation === 'enhance' ? 'IMPROVE' : 'RETRY'
    };
  }
  const id =
    slotFor(e.task ?? '') ||
    (e.type === 'observer_audit'
      ? 'observer'
      : e.type === 'manager_estimate'
        ? e.agent === 'manager'
          ? 'router'
          : 'lead'
        : e.type === 'complete'
          ? 'output'
          : e.definition
            ? 'router'
            : 'observer');
  const action =
    e.actor === 'user' || e.type === 'resume'
      ? 'HUMAN'
      : {
          plan: 'DECIDE',
          replan: 'DECIDE',
          classification: 'DECIDE',
          model_change: 'SWITCH',
          effort_change: 'EFFORT',
          start: e.inputs?.length ? 'READ' : 'START',
          quality_result: 'RESULT',
          quality_skipped: 'SKIP',
          coordination: 'SYNC',
          experiment: 'TRIAL',
          experiment_stop: 'STOP',
          tool_result: 'TOOL',
          tool_error: 'TOOL',
          observer_brief: 'BRIEF',
          observer_audit: 'AUDIT',
          observation: e.advice?.decision === 'improve' ? 'ADVISE' : 'CHECK',
          role_joined: 'JOIN',
          join_declined: 'DECLINE',
          fleet_assessment: 'FIT',
          review_recheck: 'RECHECK',
          scale: 'SCALE',
          manager_estimate: 'ESTIMATE',
          budget_intervention: 'BUDGET',
          model_call: e.purpose === 'decision' ? 'DECIDE' : 'GENERATE',
          decision_skipped: 'SKIP',
          role_opinion: 'NOTE',
          tool_proposed: 'PROPOSE',
          tool_declined: 'DECLINE',
          tool_requested: 'REQUEST',
          tool_staged: 'CHECK',
          tool_published: 'PUBLISH',
          tool_rejected: 'REJECT',
          shell_result: 'TOOL',
          shell_error: 'ERROR',
          role_skipped: 'SKIP',
          finish: e.reusedFrom ? 'REUSE' : 'WRITE',
          usage: 'USAGE',
          complete: 'DONE',
          invalid: 'ERROR'
        }[e.type] || e.type.toUpperCase();
  return {id, action};
}

// Keep the step-level projection for the inspector, replay and provenance.
// The diagram has a single vertex per instance, even with several models.
export function instanceGraph({nodes, pipes, instanceUsage}: Frame, selection: Partial<Selection> = {}) {
  const groups = new Map<string, StepNode[]>(),
    cards: Record<string, Card> = {},
    owner: Record<string, string> = {};
  for (const node of Object.values(nodes)) {
    const key = node.instance ? 'instance/' + node.instance.id : 'process/' + node.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(node);
  }
  for (const steps of groups.values()) {
    const first = steps.find(n => n.id === 'lead') ?? steps[0];
    const selected = steps.find(n => n.id === selection.node);
    const active = steps.find(n => n.active || n.phase === 'running');
    const pinned = selection.pinned || selection.pipe || selection.event;
    const shown =
      (pinned && selected) ||
      active ||
      steps.find(n => ['retry', 'improve', 'failed'].includes(n.phase)) ||
      steps.findLast(n => n.phase === 'done') ||
      selected ||
      steps[0];
    for (const n of steps) owner[n.id] = first.id;
    const usage = instanceUsage?.get(first.instance?.id ?? '');
    const total = (key: 'cost' | 'input' | 'output') => usage?.[key] ?? steps.reduce((sum, n) => sum + n[key], 0);
    cards[first.id] = {
      ...shown,
      id: first.id,
      step: shown.id,
      steps,
      selected: !!selected,
      active: steps.some(n => n.active),
      input: total('input'),
      output: total('output'),
      cost: total('cost')
    };
  }
  // A common Verifier and a tool reviewer have separate SDK identities.
  // Number their cards together without changing the dispatch roster.
  const common = cards.reviewer;
  if (common?.officer?.role === 'Verifier') {
    const reviewers = Object.values(cards).filter(card => card.instance?.role === 'Verifier');
    if (reviewers.length) {
      for (const [index, card] of [common, ...reviewers].entries()) {
        card.displayMember = {
          ...(card.instance ?? {id: 'verifier', label: card.title, role: card.role, tasks: ['T5'], addressable: false}),
          ordinal: index + 1,
          count: reviewers.length + 1,
          behavior: card === common ? '成果物と要件の照合' : '共有ツールの独立検査'
        };
      }
    }
  }
  const connections = new Map<string, Route>();
  for (const part of pipes) {
    const from = owner[part.from],
      to = owner[part.to];
    if (!from || !to || from === to) continue;
    const id = from + '-' + to;
    const line: Route = connections.get(id) ?? {id, from, to, label: '', dash: true, parts: [], transfers: []};
    line.parts.push(part);
    line.dash &&= part.dash;
    line.transfers.push(...part.transfers);
    connections.set(id, line);
  }
  const routes = [...connections.values()];
  for (const line of routes) {
    line.label = [...new Set(line.parts.map(p => p.label))].join('・');
    line.transfers.sort((a, b) => a.e.seq - b.e.seq);
  }
  return {cards, owner, routes};
}

export function project(plan: Plan, seen: RunEvent[]): Frame {
  // Replay against the assignment as of this event, even when the caller
  // has the final plan for a run that went through multiple repairs.
  plan = seen.findLast(e => e.definition)?.definition ?? plan;
  const {nodes, pipes} = topology(plan);
  const current = seen.at(-1);
  const status = current?.status || (plan.issues.length ? 'blocked' : 'ready');
  const frame: Frame = {
    plan,
    nodes,
    pipes,
    current,
    status,
    completed: 0,
    bySeq: new Map(),
    reports: [],
    observations: [],
    joins: [],
    scales: [],
    pool: {},
    estimates: [],
    interventions: [],
    instanceUsage: new Map(),
    profile: plan.observer,
    trace: coordination(plan, seen)
  };
  const add = (id: string, e: RunEvent | null | undefined, action: string, text: string) =>
    nodes[id].feed.push({e, action, text});
  frame.report = seen.findLast(e => e.rev === current?.rev && e.report)?.report;
  if (frame.report && !frame.report.metrics)
    frame.report = {...frame.report, metrics: replayMetrics(seen.filter(e => e.seq <= frame.report!.seq))};
  if (nodes.reporter && !frame.report) add('reporter', null, 'PLAN', nodes.reporter.reason);
  if (!plan.tasks.length) {
    for (const node of Object.values(nodes)) {
      node.phase = 'blocked';
      add(node.id, current, 'PLAN', node.id === 'observer' ? (plan.observer?.definition ?? plan.reason) : node.reason);
    }
    add('observer', current, 'HOLD', plan.issues.join(' / '));
    return frame;
  }
  if (!current) {
    if (plan.observer) add('observer', null, 'BRIEF', plan.observer.name + ' · ' + plan.observer.focus[0]);
    add('observer', null, 'PLAN', '推計 ' + usd(initialEstimate(plan)) + ' / 予算 ' + usd(plan.config.budget));
    add('router', null, 'PLAN', plan.reason);
    add('output', null, 'PLAN', plan.outputs.join('・'));
    for (const t of plan.tasks) {
      add(slotFor(t.id), null, 'PLAN', t.name + ' → ' + t.files.join(', '));
      if (!t.model) nodes[slotFor(t.id)].phase = 'blocked';
    }
    return frame;
  }

  const events = new Map<string, RunEvent>(),
    done = new Map<string, RunEvent>(),
    reads = new Map<string, (Artifact & {source: RunEvent})[]>();
  const filesOf = (e?: RunEvent) => (e ? e.files.map(name => ({name, source: e})) : []);
  function transfer(
    from: string,
    to: string,
    e: RunEvent,
    files: (Artifact & {source: RunEvent})[],
    summary: string | undefined
  ) {
    const pipe = pipes.find(p => p.from === from && p.to === to);
    if (!pipe) return;
    const item = {pipeId: pipe.id, from, to, e, files, summary: summary ?? ''};
    pipe.transfers.push(item);
    if (!frame.bySeq.has(e.seq)) frame.bySeq.set(e.seq, []);
    frame.bySeq.get(e.seq)!.push(item);
    if (to !== 'reporter') add(from, e, 'SEND', nodes[to].title + ' · ' + summary);
    add(to, e, 'READ', nodes[from].title + ' · ' + summary);
    nodes[to].artifacts.push(...files.map(f => ({...f, action: 'READ', seq: e.seq})));
  }
  const rev = current.rev;
  const restored = seen.filter(e => e.rev === rev && e.discardAfter);
  for (const e of seen) {
    const {id, action} = activity(e);
    const node = nodes[id];
    if (e.type === 'usage') {
      if (e.instance) {
        const total = frame.instanceUsage.get(e.instance) ?? {input: 0, output: 0, cost: 0};
        for (const field of ['input', 'output', 'cost'] as const) total[field] += e[field] ?? 0;
        frame.instanceUsage.set(e.instance, total);
      }
      const recipient = node || nodes.observer;
      recipient.input += e.input ?? 0;
      recipient.output += e.output ?? 0;
      recipient.cost += e.cost ?? 0;
    }
    if (e.rev !== rev) continue;
    // Keep all debits, but display the selected version's artifacts.
    if (restored.some(r => e.seq > (r.discardAfter ?? 0) && e.seq < r.seq)) continue;
    events.set(e.event_id, e);
    if (e.report && nodes.reporter) {
      const {manager, observer, summary} = e.report;
      transfer(
        plan.researchOnly || plan.resolved === 'single' ? 'router' : 'lead',
        'reporter',
        e,
        [],
        manager.role + ' · ' + manager.answer
      );
      transfer('observer', 'reporter', e, [], observer.role + ' · ' + observer.answer);
      add('reporter', e, 'REPORT', summary);
    }
    if (e.budgetAudit) frame.budgetAudit = e;
    if (e.type === 'plan' || e.type === 'replan') {
      add('observer', e, 'READ', '予算 ' + usd(plan.config.budget) + ' · 上限 ' + plan.config.seconds + ' 秒');
      add('router', e, 'DECIDE', e.text);
      if (!e.definition?.issues.length) {
        if (plan.researchOnly) transfer('observer', 'router', e, [], '実行条件を確認');
        if (plan.searches) {
          for (const t of plan.tasks.filter(t => t.webSearch))
            transfer(plan.researchOnly ? 'router' : 'observer', slotFor(t.id), e, [], t.perspective);
        } else transfer('observer', 'lead', e, [], '実行条件を確認');
      }
      nodes.router.phase = nodes.router.officer && e.type === 'plan' ? 'waiting' : 'done';
    } else if (e.type === 'observer_brief') {
      frame.profile = e.profile;
      add('observer', e, action, e.text);
    } else if (e.type === 'tool_proposed') {
      add(id, e, action, e.text);
      if (id !== 'lead') transfer(id, 'lead', e, [], e.text);
    } else if (e.type === 'manager_estimate') {
      frame.estimates.push(e);
      add(id, e, action, e.text);
    } else if (e.type === 'budget_intervention') {
      frame.interventions.push(e);
      add('observer', e, action, e.text);
    } else if (e.type === 'observer_audit') {
      frame.audit = e;
      add('observer', e, action, e.text);
    } else if (e.type === 'observation') {
      frame.observations.push(e);
      add('observer', e, action, e.text);
      for (const issue of e.advice?.issues ?? []) {
        if (nodes[slotFor(issue.target)]) add(slotFor(issue.target), e, 'ADVISE', issue.name);
      }
    } else if (e.type === 'scale') {
      frame.scales.push(e);
      frame.pool = e.active ?? {};
      // A failed invocation may release its slot without a finish while a peer is still working.
      for (const change of e.changes ?? []) {
        for (const {task} of change.released ?? []) {
          const released = nodes[slotFor(task)];
          if (released?.phase === 'running') released.phase = 'stopped';
        }
      }
      add('observer', e, action, e.text);
    } else if (e.type === 'recovery') {
      frame.pool = {};
      for (const n of Object.values(nodes)) {
        if (n.phase === 'running') n.phase = status === 'paused' ? 'paused' : 'waiting';
      }
      add('observer', e, action, e.text);
    } else if (e.type === 'role_joined' || e.type === 'join_declined') {
      frame.joins.push(e);
      add('observer', e, action, e.text);
      if (e.type === 'role_joined') {
        for (const participant of e.review?.participants ?? (e.task ? [{id: e.task}] : [])) {
          const agent = nodes[slotFor(participant.id)];
          agent.joinEvent = e;
          add(agent.id, e, action, e.text);
        }
      }
    } else if (e.type === 'effort_change') {
      node.changes.push(e);
      add(id, e, action, e.text);
      add('observer', e, action, e.text);
    } else if (e.type === 'start') {
      delete node.reusedFrom;
      if (node.task?.quality) node.calls.push({start: e});
      node.phase = 'running';
      node.artifacts = [];
      delete node.support;
      const inputs: (Artifact & {source: RunEvent})[] = [];
      // Old runs recorded only dependencies. Resolve them as of this start
      // and label the inference instead of retroactively editing the audit.
      const refs = e.inputs ?? e.dependencies?.map(task => ({task, event_id: done.get(task)?.event_id})) ?? [];
      for (const ref of refs) {
        const source = ref.event_id && events.get(ref.event_id);
        if (!source) continue;
        // Tool requests and receipts cross a dedicated boundary. Neither
        // the requester's files nor the tool source are output artifacts.
        if (node.task?.join?.toolRequest) {
          const request = node.task.join.toolRequest;
          const kind = node.role === 'Verifier' ? '独立検査' : request.previous ? 'ツール改善依頼' : 'ツール作成依頼';
          transfer(slotFor(ref.task), id, e, [], kind + ' · ' + request.name);
          continue;
        }
        if (source.receipt) {
          const r = source.receipt;
          transfer(slotFor(ref.task), id, e, [], r.name + ' v' + r.version + (r.passed ? ' · 検査済み' : ' · 未配布'));
          continue;
        }
        // T5 receives the file and checks as a pair. Do not claim that
        // Chromium reads the T4 guide or that model prompts contain code.
        const aggregate = node.task?.tool === 'assess' && ref.task !== 'T1';
        const files = aggregate
          ? filesOf(source).filter(f => plan.delivery.goals?.includes(f.name))
          : ref.task === 'T4' && plan.delivery?.format !== 'text'
            ? (reads.get('T4') ?? []).filter(f => ['T2', 'T3'].includes(f.source.task ?? ''))
            : filesOf(source);
        inputs.push(...files);
        const summary =
          (names(files) || ref.task + ' の成果物') +
          (e.inputs ? '' : '(依存関係から復元)') +
          (node.task?.tool === 'assess'
            ? aggregate
              ? '(集計値のみ)'
              : '(担当への指示)'
            : e.task === 'Q1'
              ? '(検査項目を抽出)'
              : node.role === 'UserReviewer'
                ? plan.delivery?.format === 'text'
                  ? '(読み手の視点で確認)'
                  : '(隔離ブラウザで操作)'
                : '');
        if (ref.task === 'T1') {
          if (!nodes.router.artifacts.some(f => f.source === source)) transfer('lead', 'router', e, files, summary);
          transfer('router', id, e, files, summary);
        } else transfer(slotFor(ref.task), id, e, files, summary);
      }
      if (e.task) reads.set(e.task, inputs);
      add(id, e, action === 'READ' ? 'START' : action, e.text);
    } else if (e.type === 'finish') {
      if (e.task) done.set(e.task, e);
      if (e.support)
        node.support = e.receipt?.passed
          ? {
              ...e.support,
              note: e.receipt.name + ' v' + e.receipt.version + ' は ' + e.receipt.checks + ' 件の試験に合格しました。'
            }
          : e.support;
      if (e.reusedFrom) node.reusedFrom = e.reusedFrom;
      node.phase = e.reports?.some(r => !r.ok) ? 'failed' : 'done';
      const files = filesOf(e);
      node.artifacts.push(...files.map(f => ({...f, action: 'WRITE', seq: e.seq})));
      if (node.task?.parallelFor) {
        add(id, e, 'DONE', e.text);
        transfer(id, slotFor(node.task.parallelFor), e, [], e.text);
      } else if (node.task?.join?.toolRequest) add(id, e, e.receipt?.passed === false ? 'REJECT' : 'DONE', e.text);
      else add(id, e, e.reusedFrom ? 'REUSE' : 'WRITE', names(files));
      if (e.reports) {
        frame.reports = e.reports;
        add(id, e, 'CHECK', e.text);
        if (e.reports.some(r => !r.ok))
          add(
            id,
            e,
            'ERROR',
            e.reports
              .filter(r => !r.ok)
              .map(r => r.name)
              .join(' / ')
          );
      }
    } else if (e.type === 'retry') {
      if (done.has('T5')) {
        transfer(
          'reviewer',
          'observer',
          e,
          filesOf(done.get('T5')).filter(f => f.name === 'tests.json'),
          e.text
        );
        done.delete('T4');
        done.delete('T5');
        nodes.merge.phase = nodes.reviewer.phase = 'waiting';
        nodes.merge.artifacts = [];
        nodes.reviewer.artifacts = [];
        frame.reports = [];
      } else if (id === 'observer') add('observer', e, action, e.text);
      for (const task of e.affected ?? e.targets ?? []) {
        done.delete(task);
        delete nodes[slotFor(task)].support;
        const retry = e.targets?.includes(task);
        nodes[slotFor(task)].phase = retry ? action.toLowerCase() : 'waiting';
        if (retry) add(slotFor(task), e, action, e.text);
      }
    } else if (e.type === 'complete') {
      if (!plan.researchOnly) {
        const app = [...(reads.get('T4') ?? []), ...filesOf(done.get('T4'))];
        transfer(
          'merge',
          'output',
          e,
          app,
          plan.delivery?.goals
            ? '計算結果と根拠'
            : plan.delivery?.format === 'text'
              ? '回答と確認事項'
              : 'アプリと起動手順'
        );
      }
      const reports = filesOf(done.get('T5'));
      if (plan.researchOnly) reports.unshift(...(reads.get('T5') ?? []));
      transfer('reviewer', 'output', e, reports, done.get('T5')?.text);
      add('output', e, 'DONE', e.text);
      nodes.output.phase = 'done';
    } else if (e.type === 'role_opinion' || e.type === 'role_skipped') {
      node.phase = 'done';
      add(id, e, action, e.text);
    } else if (e.type === 'model_call' || e.type === 'decision_skipped') {
      // Manager reviews a tool proposal on the existing card. Like the
      // common roles, this call has its own batch but no task start.
      if (node.officer?.task === e.task || e.task === 'TOOLREVIEW' || (node.task?.quality && node.task.tool)) {
        if (e.type === 'model_call') node.phase = 'running';
        if (!node.calls.some(c => c.start.batch === e.batch)) node.calls.push({start: e});
      }
      const call = node.calls.find(c => c.start.batch === e.batch);
      if (call && e.purpose === 'decision') {
        call.decision ??= {};
        if (e.type === 'decision_skipped') call.decision.skipped = e;
        else call.decision.start = e;
      } else if (call?.generation) call.followup = {generation: e};
      else if (call) call.generation = e;
      add(id, e, action, e.text);
    } else if (e.type === 'usage') {
      const call = node.calls.find(c => c.start.batch === e.batch);
      if (e.task === 'TOOLREVIEW' && e.purpose === 'generation') node.phase = 'done';
      if (call && e.purpose === 'decision') {
        (call.decision ??= {}).usage = e;
        add(id, e, 'DECIDE', e.text);
      } else if (call?.followup) call.followup.usage = e;
      else if (call) call.usage = e;
      add(
        'observer',
        e,
        'USAGE',
        node.title +
          ' · ' +
          apiLabel(e.api) +
          ' · ' +
          ((e.input ?? 0) + (e.output ?? 0)).toLocaleString() +
          ' tok · ' +
          usd(e.cost ?? 0)
      );
    } else {
      if (e.type === 'invalid') node.phase = 'failed';
      add(id, e, action, e.text);
      if (e.type === 'steer') {
        for (const n of Object.values(nodes)) {
          if (
            n.task?.quality &&
            (e.target === (n.task.instance ?? n.task.agent) ||
              e.target === 'role:' + n.task.role ||
              e.target === 'role:' + (n.task.primaryRole ?? n.task.role) ||
              (n.task.duty && e.target === 'role:' + n.task.duty))
          )
            add(n.id, e, 'HUMAN', e.text);
        }
      }
    }
  }
  const stopped = ['blocked', 'failed', 'cancelled', 'limit'].includes(status);
  // Audit records and report snapshots do not start an Observer or Reporter call.
  if (status === 'completed') {
    nodes.observer.phase = 'done';
    if (nodes.reporter) nodes.reporter.phase = 'done';
    add('observer', current, 'DONE', seen.length + ' イベントを記録 · 監査 JSON 出力可');
  }
  if (status === 'paused') {
    for (const n of Object.values(nodes)) if (n.phase === 'running') n.phase = 'paused';
  }
  if (stopped) {
    for (const n of Object.values(nodes)) if (['running', 'waiting'].includes(n.phase)) n.phase = 'stopped';
    add('output', current, 'STOP', current.text);
  }
  if (stopped || status === 'completed' || status === 'paused') frame.pool = {};
  for (const entry of Object.values(frame.pool).flat()) {
    if (nodes[slotFor(entry.task)]) nodes[slotFor(entry.task)].active = true;
  }
  frame.completed = done.size;
  return frame;
}
