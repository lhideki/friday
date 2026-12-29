import {auditEstimate} from '../agents/audit.ts';
import {writingToolEvidence} from '../agents/tool-evidence.ts';
import {fitFor} from '../agents/fleet-review.ts';
import {estimateWork} from '../agents/manager.ts';
import {officerReserve} from '../agents/officers.ts';
import {contracts, noteBytes, supportTasks, userReviewReason} from '../agents/support.ts';
import type {
  Advice,
  Attachment,
  Check,
  Files,
  Findings,
  FleetFit,
  Inspection,
  Instruction,
  Join,
  Member,
  Observation,
  Plan,
  Review,
  Run,
  Section,
  Task
} from '../contracts/index.ts';
import {bindInstances, dependencyGraph} from '../fleet/formation.ts';
import {limitFor, reviewSize} from '../fleet/scaling.ts';
import {strategyBrief} from '../fleet/strategy-brief.ts';
import {classifyMission, rolePolicy, taxonomy} from '../fleet/taxonomy.ts';
import {decisionsEnabled} from '../models/agent-models.ts';
import {validate} from '../planning/assignments.ts';
import {clean} from '../planning/attachments.ts';
import {isWriting} from '../planning/deliverables.ts';
import {assignmentName, canJoin} from '../shared/roles.ts';
import {qualityRatings} from '../tools/verification/experience.ts';
import {contractKey, readToolRequest, requestEnabled, requestIntent} from '../tools/maker/contract.ts';
import {managerReview} from '../tools/maker/manager.ts';
import {remainingWorkBudget} from '../shared/question-ledger.ts';
import {supportsAnswerLead} from '../workflows/workflow-schema.ts';

interface Admission {
  review: Review;
  changes?: {task: string; previous: string; model: string}[];
  authorization?: import('../contracts/index.ts').LanguageJob;
  next?: Plan;
  task?: Task;
}
interface InspectionSpec {
  simulation?: boolean;
  assignments: unknown[];
  languages: string[];
  extension: string;
}

function suggest(s: Run, from: string, role: string, reason: string) {
  if (
    s.plan.tasks.some(t => t.role === role) ||
    s.declinedRoles?.includes(role) ||
    s.plan.features.skipReviews?.includes(role)
  )
    return;
  const requests = (s.requests ??= []);
  const prior = requests.find(r => r.role === role);
  if (prior) prior.from = [...new Set([...(prior.from ?? []), from])].sort();
  else requests.push({role, reason, from: [from]});
}

export function queueSupport(
  s: Run,
  task: Pick<Task, 'id'> & Partial<Pick<Task, 'instructions' | 'workflow'>>,
  decision?: {support?: string},
  fit?: FleetFit
) {
  if (!canJoin(s.plan)) return;
  if (fit && Object.hasOwn(contracts, fit.role) && fitFor(s, fit.role).eligible)
    suggest(s, task.id, fit.role, fit.reason);
  const {features, catalog, searches} = s.plan;
  const operations = features.operations?.length ?? 0;
  if (task.id === 'T1' && (decision?.support === 'Advisor' || (!catalog.live && features.compact && operations > 1)))
    suggest(s, task.id, 'Advisor', '設計担当が要件間の整合について助言を求めました。');
  if (!['T2', 'T3'].includes(task.id)) return;
  if (
    decision?.support === 'UserReviewer' ||
    (task.id === 'T2' && features.userReview) ||
    task.instructions?.some(text => classifyMission(text).features.userReview)
  )
    suggest(
      s,
      task.id,
      'UserReviewer',
      isWriting(task.workflow) ? '初めて読む人の視点で、本文の見出しや確認事項を点検します。' : userReviewReason
    );
  if (
    decision?.support === 'Reviewer' ||
    (!catalog.live &&
      task.id === 'T3' &&
      (task.instructions?.some(text => text.includes('査読')) || (searches > 1 && operations > 0)))
  )
    suggest(
      s,
      task.id,
      'Reviewer',
      isWriting(task.workflow)
        ? '文書の構成と根拠の整合性について独立査読を求めました。'
        : '担当者が成果物と検査手順の独立査読を求めました。'
    );
}

export function repairSupport(s: Run, advice: Pick<Advice, 'issues' | 'repeated'>) {
  if (!canJoin(s.plan)) return;
  const issues = advice.issues.filter(i => ['T2', 'T3'].includes(i.target));
  if (issues.length && s.briefing?.budgetPolicy?.recheckAfterSettlement) {
    // Only the repair batch can release this reserve. Keep the original
    // dependency gates and let Manager quote the entire remaining path again.
    for (const {role, reason} of s.deferredReviews ?? []) {
      if (
        s.plan.tasks.some(t => t.role === role) ||
        s.plan.features.skipReviews?.includes(role) ||
        s.requests?.some(r => r.role === role)
      )
        continue;
      (s.requests ??= []).push({role, reason, from: ['observer'], afterRepair: true, proactive: true});
    }
    s.deferredReviews = [];
  }
  if (issues.some(i => i.target === 'T2'))
    suggest(s, 'observer', 'UserReviewer', '未達の項目を受け、利用者の手順と結果を再評価します。');
  const policy = s.briefing?.budgetPolicy ?? taxonomy.roles.Observer.budget;
  if (
    !issues.length ||
    (issues.length < policy.adviseAfter && !advice.repeated) ||
    s.plan.tasks.some(t => t.role === 'Advisor') ||
    s.declinedRoles?.includes('Advisor') ||
    s.plan.features.skipReviews?.includes('Advisor')
  )
    return;
  (s.requests ??= []).push({
    role: 'Advisor',
    from: ['observer'],
    evidence: s.results.T5,
    targets: [...new Set(issues.map(i => i.target))],
    reason:
      (advice.repeated ? '未達項目が再発しました' : issues.length + ' 件が未達です') +
      '。修正方針を確認します。対象　' +
      issues.map(i => i.name).join('、')
  });
}

export function readyRequest(s: Run) {
  if (!canJoin(s.plan)) return;
  return s.requests
    ?.filter(
      r =>
        (!r.toolRequest && !Object.hasOwn(contracts, r.role)) ||
        [...admissionInputs(s, r), ...(r.waitFor ?? [])].every(id => s.done.includes(id))
    )
    .sort(
      (a, b) =>
        Number(!!b.toolRequest) - Number(!!a.toolRequest) ||
        Number(b.role === 'UserReviewer' && !!s.plan.features.userReview) -
          Number(a.role === 'UserReviewer' && !!s.plan.features.userReview) ||
        a.role.localeCompare(b.role)
    )[0];
}

// A Manager can line up the readers as soon as the design is signed off.
// Each reader still has its own mandatory inputs, checked at dispatch.
function admissionInputs(s: Run, request: Join) {
  if (request.toolRequest) return request.from ?? [];
  if (
    request.role === 'UserReviewer' &&
    request.from?.includes('T1') &&
    s.plan.delivery?.format === 'text' &&
    fitFor(s, request.role).recommended
  )
    return ['T1'];
  return contracts[request.role].deps;
}

function attach(plan: Plan, task: Task) {
  const targets = task.join?.targets;
  if (!targets?.length) throw Error('途中参加する担当の引き渡し先がありません。');
  const at = plan.tasks.findIndex(t => targets.includes(t.id));
  // Late reviewers can use tools already assigned to this branch. Keep
  // their input allowance and the dependency graph in lockstep.
  if (task.agentTools && requestIntent(task, plan) !== 'disable')
    for (const prior of plan.tasks.slice(0, at)) {
      if (
        prior.workflow !== 'tool-check' ||
        prior.toolUnavailable ||
        prior.receipt?.passed === false ||
        task.deps.includes(prior.id)
      )
        continue;
      task.deps.push(prior.id);
      task.supportLimit = (task.supportLimit ?? 0) + noteBytes;
      if (prior.join) prior.join.targets = [...new Set([...(prior.join.targets ?? []), task.id])];
    }
  plan.tasks.splice(at, 0, task);
  for (const t of plan.tasks.filter(t => task.role !== 'ToolMaker' && targets.includes(t.id))) {
    t.deps.push(task.id);
    t.supportLimit = (t.supportLimit ?? 0) + noteBytes;
  }
  const member: Member = {
    id: task.instance,
    agent: task.agent,
    role: task.role,
    roles: [task.role],
    label: task.label ?? task.role,
    ordinal: task.ordinal ?? 1,
    count: task.copies ?? 1,
    tasks: [task.id],
    addressable: true,
    joined: true
  };
  const name = assignmentName(member, [task]);
  if (name) member.behavior = name;
  const instances = [...plan.formation.instances];
  const prior = instances.find(i => i.id === member.id);
  if (prior) prior.tasks.push(task.id);
  else instances.push(member);
  plan.graph = dependencyGraph(plan.tasks);
  // A support assignment does not change the selected protocols or the
  // Manager's ordering of existing work. Keep the frozen dispatch policy.
  plan.formation = {...plan.formation, instances, roles: [...new Set([...plan.formation.roles, task.role])]};
  plan.estimate = plan.tasks.reduce((sum, t) => sum + t.cost, 0);
  plan.observer = strategyBrief(plan);
}

// A revised mission must not introduce a new role through reclassification.
// The same Generalist can still do research under the existing search policy.
export function roleChangeError(previous: Plan, next: Plan) {
  if (canJoin(previous)) return;
  const roles = new Set(previous.formation.instances.filter(i => i.addressable).map(i => i.role));
  const extra = next.formation.instances.find(i => i.addressable && !roles.has(i.role));
  if (extra) return '途中参加が無効のため ' + extra.role + ' を追加できません。新しい実行で編成を見直してください。';
  return undefined;
}

// A targeted intervention preserves admitted roles. Rebuild their dependency
// edges on the new specification, and never carry forward a past test result.
export function retainParticipants(previous: Plan, next: Plan, instructions: Instruction[]) {
  const conflict = roleChangeError(previous, next);
  if (conflict) next.issues.push(conflict);
  // Reclassification and steering keep the budget policy approved at launch.
  if (previous.observer?.budgetPolicy) {
    next.observer ??= strategyBrief(next);
    next.observer.budgetPolicy = previous.observer.budgetPolicy;
    next.observer.workerLimit = previous.observer.workerLimit ?? 1;
    next.observer.workerApproaches = previous.observer.workerApproaches ?? next.observer.workerApproaches;
    next.observer.fuzzy = previous.observer.fuzzy ?? next.observer.fuzzy;
    if (
      previous.config.adaptive &&
      !next.researchOnly &&
      previous.observer.budgetPolicy.reviews.some(
        role =>
          (!next.local || (next.delivery.metric && role === 'Reviewer')) && !next.features.skipReviews?.includes(role)
      )
    )
      next.config.adaptive = true;
    else delete next.config.adaptive;
    next.observer = strategyBrief(next);
  }
  if (
    !next.tasks.some(t => t.id === 'T1') ||
    !canJoin(next) ||
    (previous.delivery && previous.delivery.kind !== next.delivery?.kind)
  )
    return;
  for (const old of previous.tasks.filter(t => t.join && !next.features.skipReviews?.includes(t.role))) {
    if (old.join?.toolRequest) continue;
    const task = structuredClone(old);
    // A grant is scoped to one revision. Rebuild any links to tools only
    // after the order is accepted and independently checked again.
    const grants = previous.tasks.filter(t => t.workflow === 'tool-check' && task.deps.includes(t.id));
    if (grants.length) {
      task.deps = task.deps.filter(id => !grants.some(t => t.id === id));
      task.supportLimit = Math.max(0, (task.supportLimit ?? 0) - grants.length * noteBytes);
    }
    if (next.tasks.some(t => t.id === task.id)) continue;
    bindInstances([task], instructions);
    if (next.config.mode === 'uniform' && task.model !== next.tasks[0].model)
      next.issues.push('途中参加した担当と共通モデルの割当が一致しません');
    attach(next, task);
  }
}

// Quote the complete remaining path, including the extra input that the
// consumer receives. Keep the current plan untouched until admission.
export function reviewJoin(
  s: Run,
  request: Join,
  spec: object,
  attachments: Attachment[],
  history: Observation[]
): Admission {
  const desired =
    request.role === 'UserReviewer'
      ? s.briefing?.extended
        ? limitFor('UserReviewer')
        : reviewSize(s.plan.config.mission, s.plan.features)
      : 1;
  const {config, catalog, tasks} = s.plan;
  const quoted = request.role === 'UserReviewer' ? s.plan.budgetEstimate?.userReview : undefined;
  const tier = quoted ? quoted.model : tasks.find(t => t.role === 'Manager' && t.id === 'T4')?.model;
  const policy = rolePolicy(catalog, request.toolRequest ? 'Verifier' : request.role);
  const tiers =
    tier && config.mode === 'fleet' && !config.model && policy?.models.includes(tier)
      ? policy.models.slice(policy.models.indexOf(tier))
      : [];
  let initial: Review | undefined;
  // Fewer instances share the same checks when the full split exceeds the cap.
  for (let count = desired; count >= 1; count--) {
    // Price the full path at each review tier before reducing the number of
    // independent reviews. The final quote uses the ordinary eligible model.
    for (const reviewTier of [...tiers, '']) {
      const result = quote(s, request, spec, attachments, history, count, reviewTier);
      result.review.desired = desired;
      result.review.granted = result.next ? count : 0;
      initial ??= result.review;
      if (initial.audit?.shortfall) {
        result.review.before = initial.audit;
        // Compare the actual quoted jobs, including paired participants.
        // A policy tier need not be the model quoted for every assignment.
        const first = initial.manager?.work;
        result.changes = result.review.participants?.flatMap(({id}) => {
          const previous = first?.find(row => row.task === id)?.model;
          const model = result.review.manager?.work.find(row => row.task === id)?.model;
          return previous && model && previous !== model ? [{task: id, previous, model}] : [];
        });
      }
      if (result.next || !result.review.required || !result.review.audit?.shortfall) return result;
      if (!reviewTier && count === 1) return result;
    }
  }
  throw Error('参加する担当の個体数を確認してください。');
}

function quote(
  s: Run,
  request: Join,
  spec: object,
  attachments: Attachment[],
  history: Observation[],
  count: number,
  reviewTier: string
): Admission {
  const {config, catalog} = s.plan;
  const remaining = remainingWorkBudget(s);
  const review: Omit<Review, 'approved'> & {fit: NonNullable<Review['fit']>} = {
    request,
    remaining,
    brief: s.briefEvent,
    fit: fitFor(s, request.role)
  };
  const decline = (reason: string): Admission => ({review: {...review, reason, approved: false}});
  if (!Object.hasOwn(contracts, request.role)) return decline('登録されていない支援役です。');
  const c = contracts[request.role];
  if (!canJoin(s.plan)) return decline('この編成では役割の途中参加はできません。');
  if (!review.fit.eligible && !review.fit.present) return decline('命題の役割指定により参加を見送りました。');
  if (s.plan.researchOnly) return decline('調査だけの依頼では支援対象がありません。');
  if (request.role === 'ToolMaker') {
    const tool = readToolRequest(request.toolRequest);
    const origin = request.from?.map(id => s.plan.tasks.find(t => t.id === id));
    if (
      !config.agentTools ||
      !catalog.live ||
      !tool ||
      !origin?.length ||
      !origin.every(t => t && requestEnabled(t, s.plan) && s.done.includes(t.id))
    )
      return decline('ツールの依頼元または入力例を確認できません。');
    if (
      tool.previous &&
      !origin.every(t =>
        t?.deps.some(id => {
          const receipt = s.plan.tasks.find(job => job.id === id)?.receipt;
          return receipt?.passed && receipt.id === tool.previous && receipt.name === tool.name;
        })
      )
    )
      return decline('依頼元に配布済みの版だけを改善できます。');
    if (s.plan.tasks.some(t => t.join?.toolRequest && contractKey(t.join.toolRequest) === contractKey(tool)))
      return decline('同じ依頼をすでに受け付けています。');
  } else if (s.plan.tasks.some(t => t.role === request.role || t.instance === c.agent))
    return decline('すでに参加しています。');
  const after = request.toolRequest ? s.plan.tasks.findLastIndex(t => request.from?.includes(t.id)) : -1;
  const consumers = request.toolRequest
    ? s.plan.tasks
        .slice(after + 1)
        .filter(
          t =>
            t.agentTools &&
            t.quality &&
            requestIntent(t, s.plan) !== 'disable' &&
            catalog.models.some(m => m.id === t.model && m.tools)
        )
        .map(t => t.id)
    : c.consumers;
  const targets = consumers.filter(id => (!request.targets || request.targets.includes(id)) && !s.done.includes(id));
  if (!targets.length && request.toolRequest) return decline('共有ツールを受け取れる後続の担当がいません。');
  if (!targets.length || admissionInputs(s, request).some(id => !s.done.includes(id) || !s.results[id]))
    return decline('作業の開始条件が一致しません。');
  const preferred = config.mode === 'uniform' ? (s.plan.tasks.find(t => t.quality)?.model ?? undefined) : config.model;
  const tasks = supportTasks(
    {...request, targets, iteration: s.iteration, rev: s.rev},
    count,
    catalog,
    {
      preferred,
      reviewTier,
      disableDecisions: !decisionsEnabled(config),
      history,
      seconds: config.seconds,
      budget: config.budget,
      context: Buffer.byteLength(config.mission) + 3200,
      workflow: s.plan.tasks.find(t => t.id === 'T1')?.workflow
    },
    s.instructions
  );
  if (!tasks.length) return decline('必要な能力・権限・モデル方針が未登録です。');
  if (tasks.some(t => !t.model)) return decline('適合するモデルがありません。');
  if (request.toolRequest) {
    const n = 1 + s.plan.tasks.filter(a => a.role === 'ToolMaker').length;
    tasks[0].id = 'M' + n;
    tasks[1].id = 'V' + n;
    tasks[1].deps = [tasks[0].id];
  } else if (config.agentTools) for (const t of tasks) t.agentTools = true;
  const next = structuredClone(s.plan);
  for (const task of tasks) attach(next, task);
  // Preserve every stage in the approved graph. A calculation can have
  // fewer or more stages than a file-writing mission.
  const issues = validate(
    next.tasks,
    taxonomy.agents,
    s.plan.tasks.map(t => t.id)
  );
  if (issues.length) return decline(issues.join(' / '));
  const pending = next.tasks.filter(t => !s.done.includes(t.id));
  try {
    review.manager = estimateWork(s, next, pending, attachments, spec);
    review.work = [...review.manager.work];
  } catch {
    return decline('入力・出力の上限を超えます。');
  }
  if (s.iteration === 1 && config.iterations !== 1) {
    // Keep at least one storage repair, its dependent checks and integration
    // affordable. A larger repair is quoted in full once results are known.
    const affected = new Set([next.delivery?.format === 'text' ? 'T4' : 'T3']);
    for (const t of next.tasks) if (t.deps.some(d => affected.has(d))) affected.add(t.id);
    const policy = s.briefing?.budgetPolicy ?? taxonomy.roles.Observer.budget;
    // A review already paid for may have to run again after a repair. It
    // is no longer in the pending quote, but still belongs in the reserve.
    const repairTasks = next.tasks.filter(t => affected.has(t.id));
    let repair;
    try {
      repair = estimateWork(s, next, repairTasks, attachments, spec).ceiling;
    } catch {
      return decline('修正に必要な予算を見積もれません。');
    }
    review.repair = Math.ceil((repair * policy.repairReservePercent) / 100);
    if (review.repair) review.work.push({task: 'repair', instance: '修正余裕', ceiling: review.repair});
  }
  let authorization;
  if (request.toolRequest) {
    const owner = s.plan.tasks.find(t => t.id === 'T1' && t.role === 'Manager');
    if (!owner?.model || !s.done.includes(owner.id)) return decline('ツールを発注する Manager が見つかりません。');
    if (request.from?.some(id => id !== owner.id)) {
      authorization = managerReview(s, request, targets, owner);
      if (!authorization) return decline('Manager が申請を審査できません。');
      review.work.push({
        task: authorization.task,
        instance: owner.instance,
        model: owner.model,
        ceiling: authorization.ceiling
      });
    }
    for (const task of tasks) if (task.join) task.join.via = owner.instance;
  }
  const officers = officerReserve(s);
  if (officers) {
    review.officers = officers;
    review.work.push({task: 'oversight', instance: '監査と総括', ceiling: officers});
  }
  review.audit = auditEstimate(
    {...s, plan: next},
    review.manager,
    pending,
    (review.repair ?? 0) + officers + (authorization?.ceiling ?? 0)
  );
  review.required = review.audit.required + review.audit.buffer;
  if (review.audit.decision === 'invalid') return decline('見積もりの明細と合計が一致しません。');
  if (review.required > remaining) return decline('支援と残作業の必要額が残予算を超えます。');
  if (s.ms + (s.clock ? Date.now() - s.clock : 0) >= config.seconds * 1000) return decline('時間の上限に達しました。');
  return {
    next,
    task: tasks[0],
    authorization,
    review: {
      ...review,
      approved: true,
      participants: tasks.map(t => ({id: t.id, instance: t.instance, name: t.name, targets}))
    }
  };
}

export function supportFor(task: Task, plan: Plan, files: Files) {
  if (!task.supportLimit) return;
  return plan.tasks
    .filter(t => t.join && task.deps.includes(t.id))
    .map(t => {
      if (t.join?.toolRequest) return toolNote(t);
      const {role, note} = JSON.parse(files[t.files[0]]);
      return {role, instance: t.instance, note};
    });
}

export function toolNote(task: Task) {
  const r = task.receipt,
    purpose = task.join?.toolRequest?.purpose;
  const note = r?.passed
    ? '検査済みツール ' + r.name + ' 版' + r.version + '。shell の toolId に ' + r.id + ' を指定します。' + purpose
    : task.toolUnavailable
      ? '検査対象のツールを作成できなかったため、配布を見送りました。'
      : 'この版は検査に合格していないため利用できません。';
  return {role: task.role, instance: task.instance, note};
}

// Forward only the public, validated parts of the predecessor's decision.
// Reused tasks keep the same decisions. Never copy generated code or media.
export function handoffFor(task: Task, state: Run, files: Files) {
  if (!state.plan.catalog.live || !['T2', 'T3', 'T4'].includes(task.id)) return;
  if (task.adjustments) {
    if (task.workflow !== 'artifact') return;
    // Only the author receives an excerpt of its own previous output.
    const excerpt = files['artifact.txt']?.slice(0, 1800);
    const measurements = qualityRatings(state.refinement?.baseline ?? state)
      .filter(r => r.action && task.adjustments?.includes(r.action))
      .map(({action, score, trials}) => ({
        action,
        score,
        ...(trials?.length ? {pixels: Math.min(...trials.map(t => t.minSide ?? t.size ?? t.width ?? NaN))} : {})
      }));
    return {excerpt, adjustments: task.adjustments, measurements};
  }
  if (isWriting(task.workflow)) {
    if (task.id !== 'T4' && !task.prior) return;
    const shellActivity = task.id === 'T4' ? writingToolEvidence(state) : undefined;
    return {
      ...(shellActivity ? {shellActivity} : {}),
      ...(task.id === 'T4' || task.prior === 'T2' ? {draft: JSON.parse(files['draft.json']).sections} : {}),
      ...(task.id === 'T4' || task.prior === 'T3' ? {findings: JSON.parse(files['findings.json']).points} : {})
    };
  }
  if (state.plan.delivery.format !== 'file') return;
  const artifact = task.deps.includes('T2') && state.artifactFacts;
  const criteria = task.deps.includes('T3') && state.criteriaFacts;
  if (!artifact && !criteria) return;
  return {...(artifact ? {artifact} : {}), ...(criteria ? {criteria} : {})};
}

export function inspection(spec: InspectionSpec, files: Files, workflow: Task['workflow'], plan: Plan): Inspection {
  if (workflow === 'artifact' && spec.simulation) return {simulation: true, assignments: spec.assignments.length};
  if (workflow === 'artifact')
    return {
      languageCount: spec.languages.length,
      extension: spec.extension,
      criteria: files['criteria.json'] ? JSON.parse(files['criteria.json']).length : 0,
      bytes: Buffer.byteLength(files['artifact.txt'] ?? '')
    };
  // Only send bounded facts extracted locally from the generated files.
  if (isWriting(workflow)) {
    const {sections}: {sections: Section[]} = JSON.parse(files['draft.json']);
    const {points}: Findings = JSON.parse(files['findings.json']);
    const counts = {sections: sections.length, points: points.length, table: !!files['summary.csv']};
    if (!plan.catalog.live || !supportsAnswerLead(plan.delivery)) return counts;
    const first = sections[0]?.body.trim();
    const finding = points[0]?.trim();
    if (!first || !finding) return counts;
    // The reviewer may compare the openings without receiving either text.
    // Keep case, punctuation, signs and units. This is not a correctness test.
    return {
      ...counts,
      sameOpeningText: first === finding,
      priorPlanned: plan.tasks.some(t => (t.id === 'T2' && t.prior === 'T3') || (t.id === 'T3' && t.prior === 'T2'))
    };
  }
  throw Error('検査対象が不明です。');
}

export function supportReport(task: Task, decision: {note?: string} | undefined, implementation?: Inspection) {
  const note = clean(decision?.note ?? '模擬実行です。「' + task.name + '」の割り当てと引き継ぎを確認しました。').slice(
    0,
    160
  );
  const review =
    task.role === 'UserReviewer'
      ? {simulatedUser: true, reader: isWriting(task.workflow), perspective: task.name, checks: implementation}
      : {};
  return {[task.files[0]]: JSON.stringify({role: task.role, ...review, note}, null, 2)};
}
export function reviewChecks(tasks: Task[], files: Files): Check[] {
  return tasks
    .filter(t => t.role === 'UserReviewer' && !t.tool)
    .flatMap(t => {
      const report: {checks: Check[]} = JSON.parse(files[t.files[0]]);
      return report.checks.map((c, i) => ({
        ...c,
        instance: t.instance,
        target: c.target ?? (isWriting(t.workflow) && t.checkIndices?.[i] === 2 ? 'T3' : 'T2')
      }));
    });
}
