import {managerAnswer} from '../agents/manager.ts';
import {observerAnswer} from '../agents/observer.ts';
import {goalLabel, metricNames} from '../tools/computation/prediction/data.ts';
import type {ManagerReport, ObserverReport, Repair, Report, Run, RunEvent} from '../contracts/index.ts';
import {addMetric} from '../shared/metrics.ts';
import {userBrief} from './report-content.ts';

const milestones = new Set([
  'plan',
  'replan',
  'classification',
  'role_joined',
  'role_opinion',
  'role_skipped',
  'final_review',
  'report_retry',
  'manager_estimate',
  'budget_intervention',
  'observer_audit',
  'start',
  'usage',
  'decision_skipped',
  'invalid',
  'finish',
  'experiment_stop',
  'observation',
  'retry',
  'quality_result',
  'quality_skipped',
  'pause',
  'paused',
  'resume',
  'recovery',
  'cancel',
  'blocked',
  'complete',
  'limit',
  'error'
]);
const titles: Record<string, string> = {
  completed: '完了報告',
  limit: '上限到達の報告',
  cancelled: '中止報告',
  failed: '失敗報告',
  blocked: '保留報告',
  paused: '一時停止中の報告',
  pausing: '停止待ちの報告',
  running: '進捗報告'
};

export function reconcile(s: Pick<Run, 'status'>, manager: ManagerReport, observer: ObserverReport) {
  const doubts = [];
  if (manager.done < manager.total && observer.verdict === 'complete')
    doubts.push('Manager に未完了の作業があり、Observer の完了判定と一致しません。');
  if (
    s.status === 'completed' &&
    (!manager.total ||
      manager.done !== manager.total ||
      observer.verdict !== 'complete' ||
      !observer.fixed.total ||
      observer.fixed.total !== observer.fixed.passed ||
      observer.user.total !== observer.user.passed)
  )
    doubts.push('完了を裏付ける成果と監査結果が揃っていません。');
  if (observer.remaining < 0) doubts.push('実績と予約額の合計が予算を超えています。');
  if (observer.reserved && ['failed', 'cancelled', 'limit', 'blocked', 'completed'].includes(s.status))
    doubts.push('未精算の予約があります。提供元で実際の使用量をご確認ください。');
  if (manager.remainingEstimate > observer.budget - observer.spent - (observer.questionCost ?? 0))
    doubts.push('Manager の残作業の見積もりが、支出を差し引いた予算を超えています。');
  return doubts;
}

function repairRecord(s: Run, event: RunEvent, evidence?: number): Repair {
  const advice = s.observation;
  const issues = advice?.issues.map(i => i.name) ?? [];
  const user = advice?.userChecks ?? [];
  const result =
    advice?.phase === 'verification'
      ? '前回の検査は ' +
        advice.passed +
        '/' +
        advice.total +
        ' 件' +
        (user.length ? '、利用者視点は ' + user.filter(c => c.ok).length + '/' + user.length + ' 件' : '') +
        'が合格でした。'
      : '';
  const targets = (event.targets ?? []).map(id => id + '(' + s.plan.tasks.find(t => t.id === id)?.name + ')');
  const text =
    result +
    '反復 ' +
    event.iteration +
    ' で ' +
    targets.join('、') +
    ' に差し戻しました。' +
    (issues.length ? '修正対象は「' + issues.join('」「') + '」です。' : '');
  return {source: event.seq, evidence, iteration: event.iteration, targets: event.targets ?? [], issues, text};
}

function headline(s: Run, event: RunEvent, manager: ManagerReport, observer: ObserverReport, doubts: string[]) {
  if (event.httpStatus && (event.type === 'error' || event.type === 'blocked')) return event.text;
  if (doubts.length) return doubts[0];
  const {fixed, user} = observer;
  switch (s.status) {
    case 'completed': {
      const goal = s.reports.find(r => r.ok && r.objective)?.objective;
      if (goal)
        return (
          '最終評価の ' +
          metricNames[goal.metric] +
          ' は ' +
          goal.validation.toFixed(4) +
          ' です。目標 ' +
          goalLabel(goal) +
          ' は' +
          (goal.achieved ? '達成' : '未達') +
          'です。成果物の検査は ' +
          fixed.passed +
          '/' +
          fixed.total +
          ' 件合格しました。'
        );
      const delivery = s.plan.researchOnly
        ? s.plan.catalog.live
          ? '調査結果をまとめました。'
          : '模擬調査の結果をまとめました。'
        : s.plan.delivery?.goals
          ? '計算結果と検証用のファイルを作成しました。'
          : s.plan.delivery?.simulation
            ? '担当間の引き継ぎを模擬しました。ファイルの作成と受入試験は行っていません。'
            : s.plan.delivery?.previewOnly
              ? '担当と作業の流れを確認しました。本文の生成や外部操作は行っていません。'
              : s.plan.delivery?.purpose === 'handoff'
                ? '下書きと確認事項をまとめました。外部操作は行っていません。'
                : s.plan.delivery?.purpose === 'design'
                  ? '設計案をまとめました。アプリの生成や公開は行っていません。'
                  : s.plan.delivery?.purpose === 'brief'
                    ? '制作指示書をまとめました。素材の制作は行っていません。'
                    : s.plan.delivery?.purpose === 'procedure'
                      ? '実行手順と確認方法をまとめました。コードの実行は行っていません。'
                      : s.plan.delivery?.file
                        ? s.plan.delivery.file + ' を作成しました。'
                        : s.plan.delivery?.kind === 'analysis'
                          ? '集計表と解説を作成しました。'
                          : s.plan.delivery?.format === 'text'
                            ? s.plan.catalog.live
                              ? '回答をまとめました。'
                              : '回答の下書きを作成しました。'
                            : '成果物と利用手順を作成しました。';
      return (
        delivery +
        '検査 ' +
        fixed.passed +
        '/' +
        fixed.total +
        ' 件' +
        (user.total ? '、利用者視点 ' + user.passed + '/' + user.total + ' 件' : '') +
        'に合格しました。'
      );
    }
    case 'blocked':
      return s.plan.issues[0] ?? '実行を保留しています。';
    case 'cancelled':
      return '実行を中止しました。未完了の作業は確定していません。';
    case 'failed':
    case 'limit':
      return event.text;
    default:
      return observer.verdict === 'improve' ? '未達項目を確認し、修正を提案しました。' : manager.answer;
  }
}

function nextStep(s: Run, manager: ManagerReport, observer: ObserverReport, doubts: string[]) {
  switch (s.status) {
    case 'completed':
      if (doubts.length) return '未確認事項と根拠となる記録をご確認ください。';
      if (s.plan.delivery?.simulation) return '成果物を作成するには実モデルで実行してください。';
      if (s.plan.delivery?.goals) return '実測した結果と、どのデータで検証したかをご確認ください。';
      if (s.plan.delivery?.previewOnly) return '本文の作成には実モデルを選んでください。';
      if (s.plan.delivery?.file) return '出力内容を確認し、' + s.plan.delivery.file + ' を保存してください。';
      if (s.plan.delivery?.format === 'text')
        return s.plan.delivery.kind === 'analysis'
          ? '集計値をご確認ください。表は CSV でも保存できます。'
          : '回答をご確認ください。本文は Markdown でも保存できます。';
      if (!s.plan.researchOnly) return '成果物と利用手順をご確認ください。';
      return s.plan.catalog.live ? '調査結果と出典をご確認ください。' : 'Web 検索の呼び出しは模擬しています。';
    case 'paused':
      return '必要に応じて指示を追加し、再開してください。';
    case 'limit':
      return '上限と残作業を確認し、実行条件を見直してください。';
    case 'blocked':
      return '命題と実行条件をご確認ください。';
    case 'failed':
      return '監査記録の停止理由をご確認ください。';
    case 'cancelled':
      return '中止した時点までの履歴を確認できます。';
    case 'pausing':
      return '進行中の作業が終了したところで停止します。';
  }
  if (observer.issues.length) return '修正対象は ' + observer.issues.join('、') + ' です。';
  return manager.next.length ? '現在の工程は ' + manager.next.join('、') + ' です。' : '最終判定を確認しています。';
}

// Attach the interview to the same immutable checkpoint. The Reporter
// never receives raw prompts, files, attachments, search text or API keys.
export function reportAt(s: Run, event: RunEvent): Report | undefined {
  const metrics = addMetric((s.metrics ??= {}), event, s.plan);
  if (s.reportSources?.rev !== s.rev) s.reportSources = {rev: s.rev, interventions: [], repairs: []};
  const refs = s.reportSources;
  // Count actual, metered tool calls separately from slots in the plan.
  // A pending or failed response is never evidence of zero external calls.
  const search = (s.searchActivity ??= {calls: 0, citations: 0, simulated: 0, pending: 0});
  const webSearch =
    event.api === 'responses' &&
    s.plan.catalog.live &&
    s.plan.tasks.some(task => task.id === event.task && task.webSearch);
  if (webSearch) {
    if (event.type === 'model_call') search.pending++;
    if (event.type === 'usage') {
      search.pending = Math.max(0, search.pending - 1);
      search.calls += event.searchCalls ?? 0;
    }
  }
  if (event.research) {
    search.simulated += Number(event.research.simulated);
    search.citations += event.research.citations;
  }
  refs.repairs ??= [];
  // Trial selection ends before independent evaluation. Keep its reason
  // separate from the later decision to stop improving the report.
  if (event.type === 'start' && event.task === 'T2') delete refs.experiment;
  if (event.type === 'experiment_stop' && event.attempts !== undefined && event.valid !== undefined && event.stopCode) {
    refs.experiment = {
      source: event.seq,
      attempts: event.attempts,
      valid: event.valid,
      stopCode: event.stopCode,
      text: event.attempts + ' 回の提案で ' + event.valid + ' 案を検証しました。' + event.text
    };
  }
  if (event.type === 'finish' && event.task === 'T5') {
    refs.preview = event.files?.includes('preview.png')
      ? {rev: s.rev, iteration: s.iteration, mobile: event.files.includes('mobile.png')}
      : null;
  }
  if (event.task && (event.type === 'usage' || event.type === 'decision_skipped')) {
    if (event.purpose === 'decision') (refs.decided ??= []).push(event.task);
    else (refs.settled ??= []).push(event.task);
  }
  if (['finish', 'invalid', 'start'].includes(event.type)) {
    if (refs.settled) refs.settled = refs.settled.filter(id => id !== event.task);
    if (refs.decided) refs.decided = refs.decided.filter(id => id !== event.task);
  }
  if (event.estimate || event.definition) refs.manager = event.seq;
  if (event.type === 'finish' || event.type === 'retry') refs.progress = event.seq;
  if (event.phase === 'repair' && event.estimate)
    refs.repair = {
      tasks: event.estimate.work.map(w => w.task),
      expected: event.estimate.expected,
      ceiling: event.estimate.ceiling
    };
  if (event.budgetAudit || event.advice || event.intervention || event.type === 'observer_brief' || event.quality)
    refs.observer = event.seq;
  if (event.intervention) {
    const {action, before, after} = event.intervention;
    refs.interventions.push({
      source: event.seq,
      action,
      forecast: before.forecast,
      revised: after?.forecast,
      text: event.text
    });
  }
  if (event.type === 'retry') {
    delete refs.repair;
    if (event.phase !== 'enhancement') refs.repairs.push(repairRecord(s, event, refs.observer));
  }
  if (!milestones.has(event.type) && !(event.type === 'model_call' && webSearch)) return;
  const manager = managerAnswer(s, refs);
  const observer = observerAnswer(s, refs.observer, [...refs.interventions]);
  if (refs.experiment) observer.experiment = refs.experiment;
  const doubts = reconcile(s, manager, observer);
  if (doubts.length) {
    manager.outputs = [];
    manager.researchFiles = [];
  }
  let summary = headline(s, event, manager, observer, doubts);
  if (s.plan.config.finalReview) {
    const result = (target: 'answer' | 'report') => {
      const reading = s.finalReview?.[target];
      return reading?.rev === s.rev && reading.iteration === s.iteration ? reading.reason : '未確認';
    };
    summary +=
      (s.plan.config.finalReview === 'self' ? ' 自己査読' : ' 独立査読') +
      ' (回答 ' +
      result('answer') +
      '、報告書 ' +
      result('report') +
      ')';
  }
  const next = nextStep(s, manager, observer, doubts);
  const brief = userBrief(s, manager, observer, doubts, refs.preview);
  return {
    role: 'Reporter',
    id: s.id,
    seq: event.seq,
    rev: s.rev,
    iteration: s.iteration,
    status: s.status,
    live: s.plan.catalog.live,
    local: s.plan.local,
    objective: s.reports.find(r => r.ok && r.objective)?.objective,
    ...(s.officerNotes ? {opinions: Object.values(s.officerNotes).filter(item => item.rev === s.rev)} : {}),
    strategy: s.plan.observer?.name ?? s.plan.resolved,
    title: doubts.length ? '確認が必要な報告' : titles[s.status],
    summary,
    next,
    brief,
    doubts,
    manager,
    observer,
    metrics: structuredClone(metrics),
    research: {...search},
    repairs: [...refs.repairs]
  };
}
