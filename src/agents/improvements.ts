import type {Check, Improvement, Join, Rating, Run} from '../contracts/index.ts';
import {taxonomy} from '../fleet/taxonomy.ts';
import {canJoin} from '../shared/roles.ts';
import {improvements, qualityRatings} from '../tools/verification/experience.ts';

// A finite list of different checks. Unused budget is not a reason to
// repeat a successful review or expand the approved search scope.
export function qualityRequest(s: Run): Join | undefined {
  if (s.plan.delivery?.goals) return;
  const {features, tasks, researchOnly} = s.plan;
  if (!canJoin(s.plan) || researchOnly || s.done.includes('T4')) return;
  const policy = s.briefing?.budgetPolicy ?? taxonomy.roles.Observer.budget;
  if (
    s.briefing?.extended &&
    policy.reviews.length &&
    s.iteration === 1 &&
    s.done.includes('T1') &&
    !s.done.includes('T2') &&
    !s.done.includes('T3') &&
    !tasks.some(t => t.role === 'Advisor') &&
    !s.declinedRoles?.includes('Advisor') &&
    !features.skipReviews?.includes('Advisor') &&
    !s.requests?.some(r => r.role === 'Advisor')
  )
    return {
      role: 'Advisor',
      from: ['observer'],
      reason: '設計段階で要件の漏れや例外条件を確認し、担当者へ助言します。',
      proactive: true
    };
  if (!s.done.includes('T2') || !s.done.includes('T3')) return;
  const reasons: Record<string, string> =
    s.plan.delivery?.format === 'text'
      ? {Reviewer: '回答の構成と根拠を独立に査読します。', UserReviewer: '読み手の立場で見出しと確認事項を点検します。'}
      : {
          Reviewer: '統合前に仕様と成果物、受入手順の整合性を独立に査読します。',
          UserReviewer: '初めて使う人が目的の結果を得られるか確認します。'
        };
  const candidates = features.userReview
    ? policy.reviews.toSorted((a, b) => Number(b === 'UserReviewer') - Number(a === 'UserReviewer'))
    : policy.reviews;
  for (const role of candidates) {
    if (
      tasks.some(t => t.role === role) ||
      s.declinedRoles?.includes(role) ||
      s.requests?.some(r => r.role === role) ||
      features.skipReviews?.includes(role)
    )
      continue;
    return {role, from: ['observer'], reason: reasons[role], proactive: true};
  }
  return undefined;
}

// The Observer selects verified, actionable findings. Never treat model
// prose as code, give it control over task IDs, or order another search.
export function nextOpportunity(
  s: Run,
  combine = false,
  limit = Infinity,
  skipped: Iterable<string> = []
): Improvement | {stop: string} | undefined {
  const {config, resolved, features, researchOnly, tasks, delivery} = s.plan;
  const policy = s.briefing!.budgetPolicy;
  if (
    config.mode !== 'fleet' ||
    researchOnly ||
    !policy?.improvementPasses ||
    !policy.reviews.length ||
    s.reserved ||
    s.qualityStop
  )
    return;
  const adaptive = config.adaptive && policy.manualPatience > 0;
  const tried = new Set([...skipped, ...(s.qualityHistory ?? []).flatMap(h => h.proposal.actions ?? [])]);
  const left = adaptive
    ? Infinity
    : Math.min(
        (config.iterations ?? Infinity) - s.iteration,
        policy.improvementPasses - (s.qualityHistory?.length ?? 0)
      );
  const eligible = (role: string) => policy.reviews.includes(role) && !features.skipReviews?.includes(role);
  const assessment = s.officerNotes?.Observer;
  const priority = assessment?.rev === s.rev ? assessment.priority : undefined;
  const prefer = (a: string | undefined, b: string | undefined) => Number(b === priority) - Number(a === priority);
  if (delivery?.goals) {
    if (!delivery.assisted) return;
    const pending = s.reports
      .flatMap(r => r.opportunities ?? [])
      .filter(item => eligible(item.role) && !tried.has(item.topic))
      .map(item => ({
        ...item,
        target: resolved === 'single' ? 'T4' : tasks.find(t => t.tool === 'assess' && t.role === item.role)?.id
      }))
      .filter(item => item.target)
      .sort((a, b) => prefer(a.topic, b.topic) || policy.reviews.indexOf(a.role) - policy.reviews.indexOf(b.role));
    if (!pending.length) return {stop: '確認できる集計結果について、追加の査読が必要な項目は残っていません。'};
    if (left <= 0) return {stop: '追加評価と改善の反復上限に達しました。'};
    // Review all findings assigned to the same person in one request.
    const selected = (
      left > 1 && !combine
        ? adaptive
          ? pending.slice(0, 1)
          : pending.filter(item => item.role === pending[0].role)
        : pending
    ).slice(0, limit);
    return {
      analysis: true,
      actions: selected.map(item => item.topic),
      reason: selected.map(item => item.reason).join(''),
      targets: [...new Set(selected.map(item => item.target!))]
    };
  }
  const writing = delivery?.format === 'text';
  if (adaptive && writing && eligible('Reviewer')) {
    const items = s.reports.find(r => r.coverage)?.coverage?.items ?? [];
    const gaps = [...new Set(items.filter(r => !r.present && !tried.has('point' + r.point)).map(r => r.point))];
    if (gaps.length) {
      const points = gaps.sort((a, b) => prefer('point' + a, 'point' + b)).slice(0, combine ? limit : 1);
      return {
        content: true,
        targets: ['T4'],
        actions: points.map(i => 'point' + i),
        reason:
          '設計の要点のうち ' +
          points.join('、') +
          ' 番目にある数値や指定語の記載漏れを確認します。' +
          '原稿と所見に照らして補い、ほかの要点を維持してください。根拠のない数値は追加しません。'
      };
    }
  }
  const allowed = writing ? ['headings', 'reading'] : ['touch', 'focusRing', 'controlText'];
  const excluded = new Set(skipped);
  function canImprove(finding: Rating) {
    const {action, score, aspect} = finding;
    if (!action || !allowed.includes(action) || excluded.has(action)) return false;
    if (!tried.has(action) && !s.plan.improvements?.includes(action)) return true;
    // A better score may still fall short of the objective. Permit another
    // measured change on the same control only while it keeps improving.
    if (!adaptive || writing || !s.plan.catalog.live || delivery?.kind !== 'artifact') return false;
    const last = s.qualityHistory?.findLast(h => h.proposal.actions?.includes(action));
    return last?.accepted && last.after[aspect] === score && score > last.before[aspect];
  }
  const candidates =
    eligible('UserReviewer') && (!delivery?.file || !writing) && !delivery?.previewOnly
      ? qualityRatings(writing ? {reports: s.reports} : s)
          .filter(f => (f.suggested || f.score < policy.improvementTarget) && canImprove(f))
          .sort((a, b) => prefer(a.action, b.action) || a.score - b.score)
      : [];
  const deferred =
    canJoin(s.plan) &&
    policy.recheckAfterSettlement &&
    s.deferredReviews?.find(r => eligible(r.role) && !tried.has(r.role) && !tasks.some(t => t.role === r.role));
  if (!candidates.length && !deferred) return;
  if (left <= 0) return {stop: '追加評価と改善の反復上限に達しました。'};
  if (candidates.length) {
    // When a single pass remains, bundle related improvements so that the
    // last available verification covers every outstanding observation.
    const selected = candidates.slice(0, left > 1 && !combine ? 1 : limit);
    const actions = selected.map(f => f.action!);
    const reason = selected
      .map(
        f =>
          improvements[f.action!] +
          (tried.has(f.action!)
            ? '現在 ' +
              f.score +
              ' 点です。目標 ' +
              policy.improvementTarget +
              ' 点に向け、実測結果から別の改善を試します。'
            : '')
      )
      .join('');
    return {actions, reason, targets: [writing ? 'T4' : 'T2']};
  }
  if (!deferred) return;
  return {
    role: deferred.role,
    reason: '検査に合格したため、修正用に確保していた予算で ' + deferred.role + ' の評価を追加します。'
  };
}

export function unmet(reports: Check[], userChecks: Check[] = []) {
  const failed = reports.filter(r => !r.ok);
  // A fixed check and a walkthrough may observe the same storage fault.
  // Preserve both results without requesting the same repair twice.
  return [...failed, ...userChecks.filter(c => !c.ok && !failed.some(f => f.target === c.target))];
}
