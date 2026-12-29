import {authorizeTool} from '../tools/maker/manager.ts';
import {qualityRequest} from '../agents/improvements.ts';
import type {Attachment, Join, Run} from '../contracts/index.ts';
import {readyBatch} from '../fleet/scaling.ts';
import {canJoin} from '../shared/roles.ts';
import {intervene} from './funding.ts';
import {readyRequest, reviewJoin} from './participation.ts';
import type {Runtime} from './runtime.ts';

export function pendingJoin(s: Run): Join | undefined {
  if (s.refinement || !canJoin(s.plan)) return undefined;
  return readyRequest(s) ?? qualityRequest(s);
}

export async function admit(runtime: Runtime, s: Run, proposal: Join, attachments: Attachment[]) {
  const request = proposal.toolRequest && proposal.role === 'Manager' ? {...proposal, role: 'ToolMaker'} : proposal;
  if (!canJoin(s.plan)) return;
  const files = runtime.textFiles(s.id, s.rev, s.iteration);
  const spec = JSON.parse(files['spec.json']);
  const {
    next,
    task,
    review,
    authorization,
    changes = []
  } = reviewJoin(s, request, spec, attachments, runtime.observations.history(s.plan.catalog));
  s.requests = (s.requests ?? []).filter(other =>
    request.toolRequest ? other !== proposal : other.role !== request.role
  );
  const origin = (request.from ?? []).join(' + ');
  const meta = {agent: 'observer', review, brief: s.briefEvent};
  // Only a pending, metered review can free up funds. Wait once without
  // reserving anything new, then quote the entire remaining path again.
  if (
    !next &&
    review.audit?.decision === 'adjust' &&
    !request.waitFor &&
    s.plan.catalog.live &&
    s.briefing!.budgetPolicy?.recheckAfterSettlement
  ) {
    // Never wait for a review that itself depends on an unfinished
    // consumer of the requested advice.
    const pending = readyBatch(s).filter(t => t.join);
    const waitFor = pending.map(t => t.id);
    const headroom = review.manager!.work.filter(w => waitFor.includes(w.task)).reduce((n, w) => n + w.ceiling, 0);
    if (headroom >= review.audit.shortfall) {
      s.requests.push({...proposal, waitFor});
      intervene(
        runtime,
        s,
        'recheck',
        review.audit,
        null,
        waitFor.join('、') + ' の精算後に ' + request.role + ' の参加費用を再計算します。',
        {roleRequested: request.role, waitFor}
      );
      return;
    }
  }
  // A review declined to protect the repair reserve is not a permanent
  // ban. Keep the proposal, never a quote or an authorization to spend.
  if (
    !next &&
    review.before &&
    review.repair &&
    s.briefing!.budgetPolicy?.recheckAfterSettlement &&
    ['Reviewer', 'UserReviewer'].includes(request.role)
  ) {
    (s.deferredReviews ??= []).push({role: request.role, reason: request.reason});
  }
  if (!next && request.afterRepair) return;
  if (review.before) {
    const action = !next ? 'decline' : review.granted === review.desired ? 'reassign' : 'consolidate';
    const text = !next
      ? request.role + ' の追加を見送り、残作業の予算を確保します。'
      : (action === 'consolidate'
          ? request.role + ' の担当を ' + review.desired + ' 個体から ' + review.granted + ' 個体に集約しました。'
          : request.role + ' の担当を ' + review.granted + ' 個体に保ち、見積もりを見直しました。') +
        changes
          .map(({task, previous, model}) => task + ' の候補を ' + previous + ' から ' + model + ' に変更しました。')
          .join('');
    intervene(runtime, s, action, review.before, next ? (review.audit ?? null) : null, text, {
      roleRequested: request.role,
      ...(changes.length === 1 ? changes[0] : {})
    });
  }
  if (!next) {
    (s.declinedRoles ??= []).push(request.role);
    runtime.record(s, 'join_declined', request.role + ' の参加を見送りました。' + review.reason, meta);
    return;
  }
  if (request.afterRepair) {
    s.declinedRoles = (s.declinedRoles ?? []).filter(role => role !== request.role);
    runtime.record(
      s,
      'review_recheck',
      request.role + ' の費用を修正後に再計算し、残作業と合わせて上限内であることを確認しました。',
      {agent: 'observer', budgetAudit: review.audit, brief: s.briefEvent}
    );
  }
  if (!task) throw Error('追加する担当が見つかりません。');
  if (request.toolRequest) {
    const approved = await authorizeTool(runtime, s, request, authorization);
    if (approved !== true) {
      const reason = approved || 'Manager の承認を確認できませんでした。';
      if (s.status === 'pausing') s.requests.push(proposal);
      else if (s.status === 'running')
        runtime.record(s, 'join_declined', 'ToolMaker の参加を見送りました。' + reason, {
          ...meta,
          review: {...review, approved: false, granted: 0, reason}
        });
      return;
    }
  }
  s.plan = next;
  runtime.record(
    s,
    'role_joined',
    origin +
      ' の要請で ' +
      (request.toolRequest ? 'ToolMaker と Verifier' : task.role + ' ×' + review.granted) +
      ' が途中参加しました。' +
      request.reason,
    {
      ...meta,
      task: task.id,
      instance: task.instance,
      model: task.model,
      system: task.system,
      effort: task.effort,
      definition: s.plan
    }
  );
  runtime.brief(s);
}
