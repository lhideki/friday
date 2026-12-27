import type {ResumeReview, Run} from '../../src/contracts/index.ts';
import {memberLabel, roleLabel} from '../../src/shared/roles.ts';
import {$, make} from '../dom.ts';
import {members, usd} from '../fleet/observatory.ts';

export function renderIntervention(
  isActive: boolean,
  state: Run | null,
  resumeReview?: ResumeReview | null,
  pending = false
) {
  $('pause').hidden = state?.status !== 'running';
  $('pause').disabled = pending;
  $('intervene').disabled = !isActive || pending;
  $('intervene').textContent = state?.status === 'paused' ? '✦ 介入・再開' : '✦ 途中介入';
  $('pendingInstructions').hidden = !state?.pending.length;
  $('pendingList').replaceChildren(
    ...(state?.pending ?? []).map(i =>
      make(
        'li',
        typeof i === 'string'
          ? i
          : (i.target === 'fleet' ? 'フリート全体' : i.target.replace('role:', '')) + ' · ' + i.message
      )
    )
  );
  $('undo').disabled = pending || state?.status !== 'paused';
  $('declineResearch').disabled = pending;
  $('allowExtra').disabled = pending || (!!resumeReview && resumeReview.reserve > resumeReview.remaining);
  $('searchReview').hidden = !resumeReview;
  if (resumeReview) {
    const {additional, targets, fees, estimate, remaining, reserve, manager} = resumeReview;
    $('managerProposal').hidden = !manager;
    $('declineResearch').hidden = !manager || state?.pending.length !== 1;
    $('managerProposal').textContent = manager
      ? 'Manager が「' +
        manager.topic +
        '」の調査を提案しています。' +
        manager.reason +
        ' 承認すると Researcher が命題に沿って調査し、結果を反映して設計からやり直します。'
      : '';
    $('searchQuote').textContent =
      targets.join('、') +
      ' が公開 Web を追加で ' +
      additional +
      ' 回検索します。' +
      '再開後の推計 ' +
      usd(estimate) +
      '(検索料 ' +
      usd(fees) +
      ' を含む) · 残予算 ' +
      usd(remaining) +
      '。' +
      (manager ? '再設計を含む予約上限は ' + usd(reserve) + ' です。' : '') +
      (reserve > remaining
        ? '予約額 ' + usd(reserve) + ' が残予算を超えます。指示を取り消すか新しい実行で予算を見直してください。'
        : '');
  }
  $('resume').disabled =
    pending || state?.status !== 'paused' || (!!resumeReview && (!$('allowExtra').checked || $('allowExtra').disabled));
  $('cancel').disabled = $('steer').disabled = !isActive || pending;
  $('interventionState').textContent = pending
    ? '操作の応答を待っています。次の指示は入力できます。'
    : state?.status === 'paused'
      ? '一時停止中 · 未反映の指示 ' + state.pending.length + ' 件'
      : isActive
        ? '進行中の作業が合流するまで待機します。'
        : '実行は終了しました。';
  const target = $('target').value;
  $('target').replaceChildren(new Option('フリート全体', 'fleet'));
  const agents = state ? members(state.plan).filter(i => i.addressable) : [];
  const byRole = make('optgroup'),
    byInstance = make('optgroup');
  byRole.label = '役割ごとに指示';
  byInstance.label = '個体を指定';
  for (const role of new Set(agents.flatMap(i => i.roles ?? [i.role]))) {
    const count = agents.filter(i => (i.roles ?? [i.role]).includes(role)).length;
    byRole.append(new Option(roleLabel(role) + '(' + count + ' 個体)', 'role:' + role));
  }
  for (const i of agents) byInstance.append(new Option(memberLabel(i), i.id));
  $('target').append(byRole, byInstance);
  if ([...$('target').options].some(o => o.value === target)) $('target').value = target;
}
