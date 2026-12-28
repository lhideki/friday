import {describeTime} from '../shared/time.ts';
import type {Plan, ResumeReview} from '../contracts/index.ts';
import {resumeReview} from '../runtime/replan.ts';
import type {Runtime} from '../runtime/runtime.ts';
import {memberLabel, roleLabel} from '../shared/roles.ts';

export function showPlan(p: Plan, iterations?: number) {
  const {config, budgetEstimate, budgetProjection} = p;
  if (p.delivery) console.log('成果物', p.delivery.name, p.outputs.join(' / '));
  if (p.delivery?.notice) console.log(p.delivery.notice);
  console.log('編成', p.resolved, p.reason);
  console.log('役割の途中参加', config.allowJoins ? '許可' : 'なし');
  if (config.finalReview) console.log('文章の最終査読', config.finalReview === 'self' ? '自己査読' : '独立査読');
  if (config.planning) {
    const {spent, model, effort, assessment, fallback} = config.planning;
    console.log('推定費(予算内)', spent / 1e6, 'USD', model, effort ?? '既定', assessment?.budgetReason ?? fallback);
  }
  for (const officer of p.officers ?? [])
    console.log(
      roleLabel(officer.role) +
        (officer.reading ? (officer.reading.target === 'answer' ? ' (回答査読)' : ' (報告書査読)') : ''),
      officer.calls.map(c => c.model + (c.effort ? ' (effort ' + c.effort + ')' : '')).join(' → '),
      '予約上限',
      officer.ceiling / 1e6,
      'USD'
    );
  const members = p.formation.instances.filter(i => i.addressable || i.example);
  if (members.length)
    console.log(
      p.tasks.length ? 'エージェント' : '編成例',
      members.length,
      '個体',
      members
        .filter(i => i.ordinal === 1)
        .map(i => roleLabel(i.role) + ' ×' + i.count)
        .join('、')
    );
  for (const member of members.filter(i => i.behavior)) console.log('担当', memberLabel(member));
  if (p.searches) console.log(p.catalog.live ? 'Web 検索の上限' : 'Web 検索の模擬回数', p.searches, '回');
  if (p.researchReason) console.log('Researcher', p.researchReason);
  const decisionModels = [...new Set(p.tasks.flatMap(t => (t.models?.decision ? [t.models.decision.model] : [])))];
  if (p.catalog.live && p.tasks.some(t => t.quality))
    console.log(
      'System 1',
      decisionModels.length ? 'Decisions API · ' + decisionModels.join(' / ') : '今回は判定を行いません。'
    );
  if (p.tasks.length)
    console.log(
      '割当',
      p.tasks
        .filter(t => t.quality || t.tool)
        .map(
          t =>
            t.id +
            ' ' +
            t.label +
            '(' +
            t.instance +
            ') ' +
            (!t.quality
              ? t.name
              : (t.models?.decision ? '判定 ' + t.models.decision.model + ' → ' : '') +
                '生成 ' +
                (t.model ?? '未割当') +
                (t.model ? ' (effort ' + (t.effort ?? '既定') + ')' : ''))
        )
        .join('、')
    );
  console.log(
    '予算',
    config.budget / 1e6,
    'USD',
    config.budgetMode === 'auto' ? '自動' : '手動',
    budgetEstimate?.scope ?? (budgetProjection ? '計画用概算' : '見積もり不可')
  );
  console.log('時間上限', config.seconds + ' 秒', config.autoSeconds ? '自動' : '指定');
  if (config.planning?.assessment?.time) console.log(describeTime(config.planning.assessment.time));
  if (config.iterations === null && p.observer)
    console.log(
      '最大反復は自動です。予算と時間の範囲で修正し、' +
        p.observer.budgetPolicy.repairPatience +
        ' 回連続で進展がなければ終了します。'
    );
  if (p.delivery?.dynamic) console.log('ツールの生成　AI が隔離シェルの処理を作成します。');
  if (p.observer?.adaptiveSearch)
    console.log(
      '予測の改善　開発用データで判定値や候補を検証します。' +
        (p.observer.targetTrials && p.delivery?.dynamic
          ? '目標未達の場合は予算と時間の範囲で最大 ' + p.observer.targetTrials + ' 案を試します。'
          : '')
    );
  if (config.adaptive && !p.local && !p.observer?.targetTrials)
    console.log('自己改善　初回合格後も予算と時間の範囲内で、効果が収束するまで別案を検証します。');
  else if (iterations !== undefined) console.log('最大反復', iterations, '回');
}
// Bind a command-line consent to the displayed revision and costs. Never
// restart a mission or turn a bare run ID into consent for a new search.
const consent = (q: ResumeReview) => '--approve-search=' + [q.seq, q.estimate, q.reserve].join('-');
export function showQuote(id: string, q: ResumeReview) {
  if (!q.manager) return;
  console.log('Manager の提案', q.manager.topic, q.manager.reason);
  console.log(
    'Web 検索 1 回と再設計を含む推計',
    q.estimate / 1e6,
    'USD、予約上限',
    q.reserve / 1e6,
    'USD、残予算',
    q.remaining / 1e6,
    'USD'
  );
  console.log('追加調査を承認して再開する場合は task mission:resume --', id, consent(q));
  console.log('追加検索せずに続ける場合は task mission:resume --', id, '--skip-search');
}
export function resumeMission(runtime: Runtime, id: string, option?: string) {
  const s = runtime.state(id);
  const q = resumeReview(runtime, s);
  if (!q?.manager || s.pending.length !== 1 || q.additional !== 1)
    throw Error('この実行は Manager の追加検索の確認待ちではありません。');
  if (option === '--skip-search') runtime.control(id, 'declineResearch', '', 'fleet', {seq: s.seq});
  else if (option === consent(q)) runtime.control(id, 'resume', '', 'fleet', q);
  else if (option) throw Error('見積もりが一致しません。実行 ID だけを指定して再確認してください。');
  else showQuote(id, q);
  return id;
}
