import type {Check, RunEvent} from '../../src/contracts/index.ts';
import {canJoin, roleLabel} from '../../src/shared/roles.ts';
import {jump, make, section} from '../dom.ts';
import {eventLabel, usd} from './observatory.ts';
import type {Frame, Seek} from './types.ts';

export function budgetPanel(frame: Frame, seek: Seek, manager: boolean) {
  const panel = section(manager ? 'MANAGER / 担当別の見積もり' : 'OBSERVER / 予算監査', 'budget-ledger');
  if (manager) {
    panel.append(make('p', '担当別の費用を見積もり、監査結果に応じて配分を見直します。'));
    const initial = frame.plan.budgetEstimate;
    if (initial)
      panel.append(make('p', '初回の予約額 ' + usd(initial.initial) + ' · 修正の余裕 ' + usd(initial.retry)));
    for (const e of frame.estimates.toReversed()) {
      if (!e.estimate) continue;
      const details = make('details');
      details.open = e === frame.estimates.at(-1) && e.estimate.allocations.length > 0;
      details.append(
        make(
          'summary',
          eventLabel(e) + ' · ' + (e.phase === 'repair' ? '修正' : '残作業') + ' ' + usd(e.estimate.expected)
        ),
        jump('見積時点に移動 ↗', () => seek(e.seq))
      );
      for (const item of e.estimate.allocations)
        details.append(
          make(
            'p',
            item.instance +
              ' · ' +
              item.tasks.join(' + ') +
              '　推計 ' +
              usd(item.expected) +
              ' / 予約上限 ' +
              usd(item.ceiling),
            'sub'
          )
        );
      if (!e.estimate.allocations.length) details.append(make('p', 'モデルを使う作業は完了しています。'));
      panel.append(details);
    }
    return panel;
  }
  const event = frame.budgetAudit;
  if (event?.budgetAudit) {
    const b = event.budgetAudit;
    panel.append(
      jump(eventLabel(event) + ' · 監査時点に移動 ↗', () => seek(event.seq)),
      make('p', '実績 ' + usd(b.spent) + ' ＋ 予約済み ' + usd(b.reserved) + ' ＋ 残作業 ' + usd(b.required)),
      make('strong', '合計見込み ' + usd(b.forecast) + ' / 上限 ' + usd(b.budget)),
      make('p', '今回の予約上限と、後続作業の推計額を合算しています。', 'sub')
    );
    const rows = make('details');
    rows.append(make('summary', '個体別の内訳(' + b.accounts.length + ' 個体)'));
    for (const item of b.accounts)
      rows.append(make('p', item.instance + '　実績 ' + usd(item.spent) + ' ＋ 残作業 ' + usd(item.required)));
    panel.append(rows);
  }
  for (const e of frame.interventions.toReversed()) {
    if (!e.intervention) continue;
    const {before} = e.intervention;
    const row = make('div', '', 'join-review warn');
    row.append(
      jump(eventLabel(e) + ' · 予算への介入', () => seek(e.seq)),
      make('p', e.text)
    );
    if (before.buffer)
      row.append(make('p', '修正や監査・総括に確保した ' + usd(before.buffer) + ' を含みます。', 'sub'));
    const detail = make('details');
    detail.append(make('summary', '介入前の内訳'));
    for (const a of before.accounts)
      detail.append(make('p', a.instance + '　実績 ' + usd(a.spent) + ' ＋ 残作業 ' + usd(a.required)));
    row.append(detail);
    panel.append(row);
  }
  return panel;
}

export function observerPanel(frame: Frame, seek: Seek) {
  const panel = section('OBSERVER / 編成の確認と監査');
  const {profile, observations, audit} = frame;
  if (profile) {
    panel.append(
      make('strong', profile.name + ' · ' + profile.topology),
      make('p', profile.definition),
      make('p', '協調　' + profile.protocols.join(' / '), 'sub')
    );
    for (const focus of profile.focus) panel.append(make('p', '・' + focus));
    const policy = profile.budgetPolicy;
    if (policy && frame.plan.delivery?.goals && frame.plan.tasks.length) {
      panel.append(make('strong', '残予算の使い方'));
      const {config, features, delivery} = frame.plan;
      const roles = policy.reviews.filter(role => !features.skipReviews?.includes(role));
      const passes = Math.min((config.iterations ?? Infinity) - 1, policy.improvementPasses);
      if (!delivery.assisted) panel.append(make('p', '計算と検証はローカルで行います。追加の有料査読はありません。'));
      else if (!passes || !roles.length || config.mode !== 'fleet')
        panel.append(make('p', '今回の実行条件では、合格後の追加査読は行いません。'));
      else {
        panel.append(
          make(
            'p',
            (config.adaptive
              ? '追加査読の対象がなくなるまで検証します。'
              : '合格後の追加査読は最大 ' + passes + ' 回です。') +
              '再統合と検算の費用まで残予算に収まる場合に進めます。'
          ),
          make(
            'p',
            frame.plan.resolved === 'single'
              ? '総合担当が追加の確認を行います。'
              : '追加査読の順序　' + roles.join(' → '),
            'sub'
          ),
          make('p', '元の計算結果を保ち、新たに集計した数値を照合できた版を採用します。', 'sub')
        );
      }
    } else if (policy && frame.plan.tasks.length && !frame.plan.researchOnly) {
      panel.append(make('strong', '残予算の使い方'));
      if (!canJoin(frame.plan)) panel.append(make('p', '初期の担当が固定検査の結果から改善点を選びます。'));
      else
        panel.append(
          make('p', '追加評価の順序　' + (policy.reviews.join(' → ') || '自動追加なし')),
          make(
            'p',
            '修正1回分の ' +
              policy.repairReservePercent +
              '% を確保します。未達が ' +
              policy.adviseAfter +
              ' 件以上、または再発したときは Advisor の参加を検討します。'
          )
        );
      if (policy.recheckAfterSettlement)
        panel.append(make('p', '査読・修正の精算後に、次の評価に使える金額を再確認します。', 'sub'));
      if (frame.plan.config.adaptive)
        panel.append(
          make(
            'p',
            '合格後も手動予算に収まる別案を試し、改善案がなくなるか、' +
              policy.manualPatience +
              ' 回続けて効果がなければ終了します。',
            'sub'
          )
        );
      else if (policy.improvementPasses)
        panel.append(
          make(
            'p',
            '合格後も最大 ' +
              policy.improvementPasses +
              ' 回、追加評価と改善を検討します。統合・再検査の費用まで上限内に収まる場合に進めます。',
            'sub'
          )
        );
      if (policy.improvementTarget)
        panel.append(
          make(
            'p',
            policy.improvementTarget + ' 点を目安に改善し、再検査で効果が確認できた変更だけを採用します。',
            'sub'
          )
        );
      if (canJoin(frame.plan) && policy.extendedAtMultiple)
        panel.append(
          make(
            'p',
            '推奨額の ' + policy.extendedAtMultiple + ' 倍以上で、設計時の助言と検査項目の追加を検討します。',
            'sub'
          )
        );
    }
  }
  if (frame.plan.issues.length) panel.append(make('p', frame.plan.issues.join(' / '), 'warn'));
  if (frame.interventions.length || frame.budgetAudit) panel.append(budgetPanel(frame, seek, false));
  for (const event of frame.joins.toReversed()) panel.append(joinPanel(event, seek));
  if (frame.scales.length) {
    const scale = make('details');
    scale.append(make('summary', '稼働数の増減(' + frame.scales.length + ' 件)'));
    for (const event of frame.scales.toReversed())
      scale.append(jump(eventLabel(event) + ' · ' + event.text, () => seek(event.seq)));
    panel.append(scale);
  }
  if (audit?.audit)
    panel.append(
      jump(eventLabel(audit) + '　' + audit.text, () => seek(audit.seq)),
      make('p', '開始時の必要額 ' + usd(audit.audit.required) + ' / 残予算 ' + usd(audit.audit.remaining), 'sub')
    );
  for (const e of [...observations].reverse()) {
    const a = e.advice;
    if (!a) continue;
    const entry = make('div', '', 'observation' + (a.decision === 'complete' ? '' : ' warn'));
    const label = {improve: '改善提案', enhance: '合格後の改善', complete: '完了判定', stop: '停止理由'}[a.decision];
    entry.append(
      jump(
        eventLabel(e) +
          '　反復 ' +
          e.iteration +
          (frame.plan.config.adaptive || a.iterations == null ? '' : ' / ' + a.iterations) +
          ' · ' +
          label,
        () => seek(e.seq)
      ),
      make('p', a.text)
    );
    for (const job of a.work)
      entry.append(
        make(
          'p',
          job.task +
            (job.instance ? ' / ' + job.instance : '') +
            (job.effort ? ' · effort ' + job.effort : '') +
            '　' +
            usd(job.ceiling),
          'sub'
        )
      );
    if (a.shortfall) entry.append(make('p', '不足額 ' + usd(a.shortfall)));
    panel.append(entry);
  }
  return panel;
}

export function joinPanel(event: RunEvent, seek: Seek) {
  if (!event.review) return make('div', event.text);
  const {request, approved, required, remaining, reason} = event.review;
  const box = make('div', '', 'join-review' + (approved ? '' : ' warn'));
  box.append(
    jump(eventLabel(event) + ' · ' + roleLabel(request.role) + ' · ' + (approved ? '途中参加' : '参加見送り'), () =>
      seek(event.seq)
    ),
    make('p', (request.from ?? []).join(' + ') + ' からの要請　' + request.reason)
  );
  if (reason) box.append(make('p', reason));
  if (event.review.desired && event.review.desired > 1)
    box.append(
      make(
        'p',
        '必要な観点の分担　' +
          (event.review.granted ?? 0) +
          ' / ' +
          event.review.desired +
          ' 個体' +
          (approved && (event.review.granted ?? 0) < event.review.desired ? ' · 予算内で集約' : '')
      )
    );
  if (required !== undefined)
    box.append(
      make('p', '参加に必要な額 ' + usd(required) + ' / 残予算 ' + (remaining == null ? '—' : usd(remaining)), 'sub')
    );
  if (event.review.repair) box.append(make('p', 'うち修正余裕 ' + usd(event.review.repair), 'sub'));
  if (event.review.officers) box.append(make('p', '監査・総括の確保額 ' + usd(event.review.officers), 'sub'));
  return box;
}

export function userChecks(report: {
  final?: boolean;
  reader?: boolean;
  note?: string;
  perspective?: string;
  checks?: Check[];
}) {
  const box = make('div', '', 'user-checks');
  box.append(
    make(
      'strong',
      report.final ? '最終回答 · 読みやすさ' : (report.reader ? '原稿の評価 · ' : '利用者視点 · ') + report.perspective
    ),
    make(
      'p',
      report.final
        ? '編集後の見出しと本文を固定検査で評価しました。'
        : report.reader
          ? '編集前の原稿を読者の視点で機械的に確認しました。'
          : '隔離したブラウザで操作を模擬しました。実際の利用者による承認はありません。',
      'dim'
    )
  );
  if (!report.final)
    for (const c of report.checks ?? []) box.append(make('p', (c.ok ? '✓ ' : '✕ ') + c.name, c.ok ? '' : 'warn'));
  for (const {fuzzy: f} of report.checks ?? [])
    if (f) {
      const row = make('div', '', 'fuzzy-reading');
      const meter = make('meter');
      meter.min = 0;
      meter.max = 100;
      meter.value = f.score;
      meter.setAttribute('aria-label', f.aspect + 'の目安');
      const details = make('details');
      details.append(
        make('summary', '評価の根拠と試行条件'),
        make(
          'p',
          'ファジー評価での当てはまりは、迷いやすい ' +
            f.membership.difficult +
            '、少し迷う ' +
            f.membership.mixed +
            '、迷いにくい ' +
            f.membership.easy +
            ' です。' +
            f.threshold +
            ' 点未満の項目を優先して改善します。'
        )
      );
      for (const t of f.trials)
        details.append(
          make(
            'p',
            t.width
              ? t.width + 'px 幅　最小 ' + t.minSide + 'px・' + (t.fits ? '画面内' : 'はみ出しあり')
              : t.entry
                ? t.entry + '・' + t.method + '　' + (t.corrected ? '訂正可能' : '要確認')
                : 'distinct' in t
                  ? '先頭 ' + t.columns + ' 文字で ' + t.distinct + ' 種類を識別'
                  : 'named' in t
                    ? '名前のある操作欄 ' + t.named + '/' + t.total + '・操作案内 ' + (t.intro ? 'あり' : 'なし')
                    : 'local' in t
                      ? '保存先の明記 ' + (t.local ? 'あり' : 'なし') + '・通知領域 ' + (t.status ? 'あり' : 'なし')
                      : t.columns
                        ? '1行 ' + t.columns + ' 文字　最長 ' + t.lines + ' 行'
                        : '削除前の中止 ' +
                          (t.cancelled ? '可' : '未確認') +
                          ' / 削除後の復元 ' +
                          (t.undone ? '可' : '未確認'),
            'sub'
          )
        );
      row.append(make('b', f.aspect + '　' + f.score + ' 点 · ' + f.label), meter, make('p', f.evidence), details);
      if (f.proposal) row.append(make('p', '改善案　' + f.proposal, 'warn'));
      box.append(row);
    }
  if (report.note) box.append(make('p', '担当の所見　' + report.note));
  return box;
}
