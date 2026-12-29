import {auditEstimate} from '../agents/audit.ts';
import {fitFor} from '../agents/fleet-review.ts';
import {estimateWork} from '../agents/manager.ts';
import {officerReserve} from '../agents/officers.ts';
import {computeInsights} from '../tools/computation/insights.ts';
import {metricGoal, metricRequest} from '../tools/computation/prediction/data.ts';
import type {Attachment, Delivery, Files, Instruction, Plan, ResumeReview, Run, Task} from '../contracts/index.ts';
import {targeted} from '../fleet/formation.ts';
import {candidateSlot} from '../fleet/worker-team.ts';
import {toolIntent} from '../shared/tool-intent.ts';
import {canProposeTool} from '../tools/maker/contract.ts';
import {classifyMission, hasLegacyAssignment, taxonomy} from '../fleet/taxonomy.ts';
import {orderAssignments} from '../planning/assignments.ts';
import {missionParts, revisedMission} from '../planning/mission.ts';
import {plan} from '../planning/planner.ts';
import {savedOptions} from '../planning/scope.ts';
import type {Runtime} from './runtime.ts';
import {canJoin} from '../shared/roles.ts';
import {remainingWorkBudget} from '../shared/question-ledger.ts';
import {retainParticipants, roleChangeError} from './participation.ts';

export function checkToolChange(plan: Plan, target: string, message: string) {
  const recipients = plan.tasks.filter(t => target === 'fleet' || targeted(t, target));
  const intent = toolIntent(message);
  if (intent === 'request' || intent === 'consider') {
    if (!canJoin(plan))
      throw Error(
        plan.resolved === 'single'
          ? 'Single では ToolMaker を追加できません。途中参加を許可した複数担当の編成で実行してください。'
          : '途中参加が無効のため ToolMaker を追加できません。'
      );
    if (!plan.catalog.live || !plan.config.agentTools) throw Error('この実行では共有ツールの作成が無効です。');
    if (!recipients.some(canProposeTool))
      throw Error('この担当からはツールを申請できません。申請できる作業の Manager を指定してください。');
  }
  if (!plan.delivery?.goals) return;
  if (plan.delivery.metric && metricRequest(message)) {
    if (!recipients.some(t => ['cap.design', 'cap.fit'].includes(t.cap)))
      throw Error('評価指標の変更はフリート全体、設計担当、学習担当のいずれかに指示してください。');
    return;
  }
  if (!recipients.some(t => t.quality))
    throw Error(
      plan.delivery.metric
        ? '計算担当には「F1 を優先」のように評価指標を指定してください。'
        : 'この計算は入力に従って実行します。条件を変えるには命題を更新して再実行してください。'
    );
}

function offlineChange(text: string, delivery: Delivery) {
  if (delivery.metric && metricRequest(text)) return true;
  if (
    classifyMission(text).features.userReview ||
    /(?:追加の?|技術|独立)(?:査読|レビュー|評価).{0,5}(?:不要|なし|省略|禁止)/.test(text)
  )
    return true;
  if (delivery.simulation) return true;
  if (delivery.format === 'text') return /期限|決定|担当|次回|承認|採用|合意/.test(text);
  return false;
}

// Compute the next assignment without consuming pending instructions. The same
// calculation is used for the resume quote and immediately before dispatch.
function revision(runtime: Runtime, s: Run, attachments: Attachment[]) {
  const previous = s.plan;
  const {config, catalog} = previous;
  const changes: Instruction[] = s.pending.map(i => (typeof i === 'string' ? {target: 'fleet', message: i} : i));
  const proposalSource = changes.find(i => i.origin === 'manager');
  const global = changes.filter(i => i.target === 'fleet' && i.origin !== 'manager').map(i => i.message);
  const mission = revisedMission(config.mission, global);
  const instructions = [...(s.instructions ?? []), ...changes.filter(i => i.target !== 'fleet')];
  // Keep the accepted scope on a partial delivery. Adding a network
  // feature to a local app mid-run still requires a new mission.
  const proposal = {
    ...(!global.length ? s.proposal : {}),
    ...(previous.delivery?.metric
      ? {
          metric:
            changes
              .map(c => metricRequest(missionParts(c.message).instruction))
              .filter(Boolean)
              .at(-1) ?? previous.delivery.metric,
          metricGoal:
            changes
              .map(c => metricGoal(missionParts(c.message).instruction))
              .filter(Boolean)
              .at(-1) ?? previous.delivery.metricGoal
        }
      : {}),
    prepare:
      ['handoff', 'design'].includes(previous.delivery.purpose ?? '') ||
      (previous.searches > 0 && previous.delivery?.format === 'text' && attachments.length > 0)
  };
  // The delegation belongs to the committed design. A replacement design
  // must start with the strategy's own order and notification permissions.
  const {flow} = proposal;
  delete proposal.flow;
  const next = plan(
    {
      ...savedOptions(config, previous.resolved),
      mission,
      attachments,
      instructions,
      managerResearch: proposalSource?.topic ?? config.managerResearch
    },
    taxonomy.agents,
    catalog,
    proposal,
    runtime.observations.history(catalog)
  );
  retainParticipants(previous, next, instructions);
  const recipient = (t: Task, target: string) => targeted(t, target) || !!candidateSlot(t, target, next);
  if (!catalog.live && global.some(x => !offlineChange(x, next.delivery)))
    next.issues.push('モックで解釈できない追加指示です');
  for (const i of instructions) {
    if (!next.tasks.some(t => recipient(t, i.target))) next.issues.push('指示先が新しい編成にありません ' + i.target);
    if (/同期|複数端末|外部送信|認証|デプロイ/.test(i.message)) next.issues.push('個別指示で外部操作は許可できません');
  }
  // A change to shared fields invalidates the spec and its consumers.
  // Otherwise rerun only the recipients and their downstream dependencies.
  const reuse: Task[] = [];
  const changedSpec =
    !!proposalSource ||
    JSON.stringify(previous.features) !== JSON.stringify(next.features) ||
    JSON.stringify(previous.delivery?.requiredLanguages) !== JSON.stringify(next.delivery?.requiredLanguages) ||
    JSON.stringify(previous.delivery?.metricGoal) !== JSON.stringify(next.delivery?.metricGoal) ||
    previous.delivery?.metric !== next.delivery?.metric ||
    !!previous.observer?.extendedSearch !== !!next.observer?.extendedSearch ||
    !!previous.observer?.adaptiveSearch !== !!next.observer?.adaptiveSearch;
  for (const t of next.tasks) {
    if (global.length || !s.done.includes(t.id) || t.id === 'T5' || changes.some(i => recipient(t, i.target))) continue;
    if (!t.webSearch && changedSpec) continue;
    if (!t.deps.every(d => reuse.some(item => item.id === d))) continue;
    const old = previous.tasks.find(o => o.id === t.id);
    if (!old || (old.instance ?? old.agent) !== t.instance || old.perspective !== t.perspective) continue;
    if (old.deps.some(id => previous.tasks.some(task => task.id === id && task.workflow === 'tool-check'))) continue;
    if (config.mode !== 'fleet' && old.model !== t.model) continue;
    // Preserve the model and effort that produced the reused artifact.
    Object.assign(t, old);
    reuse.push(t);
    if (t.id === 'T1' && flow) {
      proposal.flow = flow;
      orderAssignments(next, flow);
    }
  }
  if (next.delivery.format === 'file' && reuse.some(t => t.id === 'T1')) next.delivery.file = previous.delivery.file;
  next.estimate = next.tasks.reduce((sum, t) => sum + t.cost, 0);
  const pending = next.tasks.filter(t => !reuse.includes(t));
  const searches = pending.filter(t => t.webSearch);
  const additional = searches.length + (s.searchUsed ?? 0) - (s.searchLimit ?? 0);
  const review: ResumeReview | null =
    catalog.live && !next.issues.length && additional > 0
      ? {
          seq: s.seq,
          additional,
          targets: searches.map(t => t.instance),
          fees: searches.reduce((sum, t) => sum + (t.toolCost ?? 0), 0),
          estimate: pending.reduce((sum, t) => sum + t.cost, 0),
          reserve: searches.reduce((sum, t) => sum + next.budgetEstimate!.amounts[t.id], 0),
          remaining: remainingWorkBudget(s)
        }
      : null;
  if (review && proposalSource) {
    if (!proposalSource.event_id || !proposalSource.reason || !proposalSource.topic)
      throw Error('調査の提案を確認してください。');
    const manager = estimateWork(s, next, pending, attachments, undefined, []);
    const audit = auditEstimate({...s, plan: next, done: [], running: []}, manager, pending, officerReserve(s));
    if (audit.decision === 'invalid') throw Error('追加調査の作業見積もりを確認できません。');
    review.manager = {event_id: proposalSource.event_id, reason: proposalSource.reason, topic: proposalSource.topic};
    review.reserve = audit.required + audit.buffer;
    review.estimate = manager.expected + audit.buffer;
  }
  return {next, changes, instructions, proposal, reuse, review};
}

// The Manager can recommend a public evidence check. Only a matching user
// approval may increase searchLimit. Declining resumes the original plan.
export function offerResearch(runtime: Runtime, s: Run, attachments: Attachment[]) {
  const fit = s.fleetAssessment;
  if (
    fit?.role !== 'Researcher' ||
    fit.rev !== s.rev ||
    s.researchOffered ||
    s.pending.length ||
    !s.done.includes(fit.task) ||
    !fitFor(s, 'Researcher').eligible ||
    !s.plan.catalog.live ||
    hasLegacyAssignment(s.plan)
  )
    return false;
  s.researchOffered = true;
  const proposal = {
    origin: 'manager',
    target: 'fleet',
    topic: fit.topic,
    event_id: fit.event_id,
    reason: fit.reason,
    message: 'Manager が Researcher の参加を提案しています。' + fit.reason
  };
  const meta = {agent: 'observer', brief: s.briefEvent, proposal: fit.event_id};
  let review;
  try {
    ({review} = revision(runtime, {...s, pending: [proposal]}, attachments));
  } catch {
    // An optional search must not invalidate the approved work if its
    // additional context cannot be quoted within the model's limits.
  }
  if (!review?.manager || review.additional !== 1 || review.reserve > review.remaining) {
    const reason = review
      ? '残作業の予算を確保するため、追加調査を見送ります。'
      : '現在の実行条件では追加調査を行えません。';
    runtime.record(s, 'join_declined', reason, {
      ...meta,
      review: {
        request: {role: fit.role, from: [fit.task], reason: fit.reason},
        fit: fitFor(s, fit.role),
        approved: false,
        reason,
        required: review?.reserve,
        remaining: review?.remaining
      }
    });
    return false;
  }
  s.pending.push(proposal);
  s.status = 'paused';
  runtime.record(s, 'paused', 'Manager が Researcher の参加を提案しました。追加検索の承認をお待ちしています。', meta);
  return true;
}

// Reject an incompatible instruction while the user can still edit it.
export function checkSteeredRoles(runtime: Runtime, s: Run, change: Instruction) {
  // Once a reading has started, a new revision would send a new set of
  // documents under the old consent. Pausing and cancellation remain available.
  if (s.finalReview) throw Error('最終査読が始まっています。条件の変更は新しい実行で指定してください。');
  if (hasLegacyAssignment(s.plan))
    throw Error('現在の生成候補にないモデルが含まれます。追加指示は新しい実行で指定してください。');
  if (change.target !== 'fleet' || canJoin(s.plan)) return;
  const {next} = revision(runtime, {...s, pending: [...s.pending, change]}, runtime.inputs(s.id));
  const conflict = roleChangeError(s.plan, next);
  if (conflict) throw Error(conflict);
}

export function resumeReview(runtime: Runtime, s: Run) {
  if (s.status !== 'paused' || !s.pending.length || !s.plan.catalog.live || hasLegacyAssignment(s.plan)) return null;
  return revision(runtime, s, runtime.inputs(s.id)).review;
}

// A reviewer can finish before the report is merged. Keep its check only
// when the exact inputs survive. A new instruction for that reviewer will
// then cover the check in its normal request, without a second pass.
function retainChecks(s: Run, next: Plan, reuse: Task[], files: Files) {
  const {improvements, delivery} = s.plan;
  if (
    !improvements?.length ||
    !delivery.assisted ||
    !next.delivery.assisted ||
    JSON.stringify(delivery.goals) !== JSON.stringify(next.delivery.goals)
  )
    return;
  const roles = next.tasks
    .filter(t => t.tool === 'assess' && s.done.includes(t.id) && t.deps.every(id => reuse.some(r => r.id === id)))
    .map(t => t.role);
  if (!roles.length) return;
  const checks = computeInsights(next, files).filter(c => roles.includes(c.role));
  const retained = improvements.filter(topic => checks.some(c => c.topic === topic));
  if (retained.length) next.improvements = retained;
}

export function applyChanges(runtime: Runtime, s: Run, attachments: Attachment[]) {
  const {next, changes, instructions, proposal, reuse, review} = revision(runtime, s, attachments);
  if (review) {
    s.status = 'paused';
    runtime.record(s, 'paused', 'Web 検索を追加する前に費用の確認が必要です');
    return;
  }
  const saved: Files = reuse.length ? runtime.textFiles(s.id, s.rev, s.iteration) : {};
  const requests = (!canJoin(next) ? [] : (s.requests ?? []))
    .map(r => ({...r, from: (r.from ?? []).filter(id => reuse.some(t => t.id === id))}))
    .filter(r => r.from.length && !r.evidence);
  // Keep the request of a reused author, never the old approval, code,
  // receipt or distribution list. Each new revision must quote it afresh.
  if (canJoin(next) && next.config.agentTools) {
    for (const task of s.plan.tasks) {
      if (task.workflow !== 'maker' || !task.join?.toolRequest) continue;
      const from = task.join.from?.filter(id => reuse.some(t => t.id === id));
      if (from?.length)
        requests.push({role: 'Manager', reason: task.join.reason, toolRequest: task.join.toolRequest, from});
    }
  }
  s.pending = [];
  delete s.fleetAssessment;
  delete s.refinement;
  delete s.qualityHistory;
  delete s.qualityStop;
  if (reuse.some(t => t.id === (next.delivery.format === 'text' ? 'T4' : 'T2'))) {
    if (s.plan.improvements) next.improvements = s.plan.improvements;
  } else {
    delete s.artifactFacts;
    retainChecks(s, next, reuse, saved);
  }
  if (!reuse.some(t => t.id === 'T3')) delete s.criteriaFacts;
  for (const task of next.tasks) {
    delete task.refinement;
    delete task.adjustments;
  }
  Object.assign(s, {
    plan: next,
    proposal,
    instructions,
    avoid: {},
    requests,
    declinedRoles: [],
    deferredReviews: [],
    userChecks: []
  });
  s.rev++;
  s.done = [];
  s.results = {};
  s.feedback = [];
  s.reports = [];
  if (s.plan.issues.length) s.status = 'blocked';
  runtime.record(s, 'replan', s.plan.issues.join(' / ') || '指示を反映して仕様を改版しました。', {
    definition: s.plan,
    targets: [...new Set(changes.map(i => i.target))]
  });
  if (s.status === 'blocked') return;
  runtime.brief(s);
  for (const t of reuse) {
    const files = Object.fromEntries(t.files.map(name => [name, saved[name]]));
    s.done.push(t.id);
    s.results[t.id] = s.id + '-' + (s.seq + 1);
    runtime.record(
      s,
      'finish',
      t.name + 'の成果を前版から再利用しました。',
      {
        task: t.id,
        agent: t.agent,
        instance: t.instance,
        model: t.model,
        system: t.system,
        ...(t.join && !t.join.toolRequest ? {support: JSON.parse(files[t.files[0]])} : {}),
        effort: t.effort,
        reusedFrom: s.rev - 1
      },
      files
    );
  }
}
