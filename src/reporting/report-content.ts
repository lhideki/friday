import type {Brief, Check, ManagerReport, ObserverReport, Preview, Report, Run} from '../contracts/index.ts';
import {qualityRatings} from '../tools/verification/experience.ts';

// Summarize only the agreed scope and the checks for this revision.
// Keep prompts, attachment contents, private instructions and raw model
// responses out of the report and its audit snapshots.
function resultRow(name: string, checks: Check[]) {
  const passed = checks.filter(c => c.ok).length;
  const failures = checks.filter(c => !c.ok).map(c => c.name);
  return [name, passed + ' / ' + checks.length, failures.length ? '未達　' + failures.join('、') : 'すべて合格'];
}

export function userBrief(
  s: Run,
  manager: ManagerReport,
  observer: ObserverReport,
  doubts: string[],
  preview?: Preview | null
): Brief {
  const {researchOnly, category, catalog, delivery} = s.plan;
  const artifact = delivery
    ? ['file', 'app'].includes(delivery.format)
    : category.includes('mission.dev') && !researchOnly;
  const writing = delivery?.format === 'text';
  const complete = s.status === 'completed' && !doubts.length;
  const scope = delivery?.simulation
    ? 'ファイル制作の模擬実行'
    : (delivery?.name ?? (artifact ? 'ファイル制作' : researchOnly ? '公開情報の調査' : '編成案'));
  const goal = delivery?.simulation
    ? (delivery.notice ?? delivery.goal)
    : (delivery?.goal ?? 'ご依頼に合わせて、必要な担当と進め方を整理します。');
  const rows = [],
    notes: string[] = [];
  const tested = s.done.includes('T5') && observer.stop !== 'evidence';
  if (tested) {
    const appChecks = s.reports.filter(c => !/^R\d+$/.test(c.target ?? ''));
    const research = s.reports.filter(c => /^R\d+$/.test(c.target ?? ''));
    if (appChecks.length)
      rows.push(
        resultRow(
          delivery?.goals
            ? delivery.dynamic && !delivery.metric
              ? '出力の再現性と保存結果の照合'
              : '入力と計算結果の照合'
            : writing
              ? delivery.kind === 'analysis'
                ? '集計値と文書の形式'
                : delivery.convert
                  ? '形式と元データの照合'
                  : delivery.file
                    ? '回答と指定形式'
                    : '文書の形式'
              : delivery?.simulation
                ? '模擬実行の引き継ぎ'
                : '成果物と受入条件',
          appChecks
        )
      );
    if (s.userChecks?.length)
      rows.push(
        resultRow(
          delivery?.simulation ? '評価担当の模擬実行' : writing ? '読み手の視点で確認' : '利用者の操作を再現',
          s.userChecks
        )
      );
    if (research.length) rows.push(resultRow(catalog.live ? '出典の形式' : '模擬調査の形式', research));
  }
  if (!rows.length)
    rows.push(['検査', '未確定', manager.total ? 'この版の検査結果はまだありません。' : '実行前に保留しています。']);
  const steps: string[] = [];
  if (artifact && complete && delivery?.simulation) steps.push(delivery.notice ?? delivery.goal);
  if (artifact && complete && !delivery?.simulation) {
    steps.push('成果物を保存し、README.md の利用手順を確認してください。');
    if (delivery.file) notes.push('生成されたコードは、内容を確認してから実行してください。');
  }
  if (writing && complete) {
    if (delivery.notice) notes.push(delivery.notice);
    if (delivery.goals) {
      if (s.plan.local) notes.push('外部モデルの使用料はかかりません。計算の根拠は各ファイルを保存して確認できます。');
    } else if (delivery.previewOnly)
      notes.push('モックで担当と作業の流れを確認しました。本文の作成には実モデルが必要です。');
    else if (delivery.convert) notes.push('変換元の表に対して行と列を照合しました。値は文字列として扱います。');
    if (delivery.file) steps.push('「' + delivery.file + '」から指定形式のファイルを保存できます。');
    if (delivery.purpose === 'code' && !delivery.previewOnly)
      notes.push('コードはテキストで提示しています。実行や動作検証は行っていません。');
    if (delivery.kind === 'analysis')
      notes.push('集計では数値列の空欄を除外します。数値以外が混在する列は集計しません。');
  }
  notes.push(...(observer.limits ?? []));
  if (observer.user.total && !delivery?.simulation)
    notes.push(
      writing
        ? '読み手の視点で原稿の構成を機械的に点検しました。実際の読者による評価は行っていません。'
        : '利用者の視点で成果物を検査しました。実際の利用者による評価は行っていません。'
    );
  if (manager.searches && (!catalog.live || !complete))
    notes.push(
      catalog.live
        ? 'この時点では出典の検査は確定していません。'
        : '調査は模擬実行です。外部サイトへのアクセスや事実確認は行っていません。'
    );
  if (
    s.searchActivity &&
    (manager.searches || s.searchActivity.calls || s.searchActivity.pending || s.searchActivity.simulated)
  ) {
    const {calls, citations, simulated, pending} = s.searchActivity;
    notes.push(
      '外部 Web 検索は ' +
        calls +
        ' 回、出典は ' +
        citations +
        ' 件です。' +
        (simulated ? '模擬調査は ' + simulated + ' 件です。' : '') +
        (pending ? '結果未確認の呼び出しが ' + pending + ' 件あります。' : '')
    );
  }
  const citations = observer.fixed.total && s.reports.find(c => c.citationReview)?.citationReview;
  if (citations)
    notes.push(
      '照合対象の出典リンク ' +
        citations.links +
        ' 件のうち、調査要約と肯定・否定を比較できたのは ' +
        citations.compared +
        ' 件、逆の記述は ' +
        citations.reversed +
        ' 件です。' +
        (citations.unlinked ? '出典が見当たらない単独の記述は ' + citations.unlinked + ' 件です。' : '') +
        '原典の本文との照合や、全主張の裏付けの確認は行っていません。'
    );
  if (!complete && manager.total) notes.push('作業中の成果は未確定です。検査に合格した版だけに成果物を掲載します。');
  const changes: string[] = [];
  if (complete) {
    if (delivery?.resultTable) {
      const audit = s.reports.find(r => r.ok && r.recalculation)?.recalculation;
      notes.push(
        audit
          ? '入力表から独立検算した範囲は ' +
              audit.groups +
              ' 組、結果表の列番号 ' +
              audit.columns.join('、') +
              ' です。'
          : '入力表からの独立検算は行っていません。集計条件と計算結果を照合してください。'
      );
      if (s.reports.some(c => c.calculationQuotesOmitted))
        notes.push(
          '列の指定以外の引用を計算担当への指示から省きました。引用部分に計算条件がある場合は、結果に反映されているか確認してください。'
        );
    }
    const coverage = s.reports.find(r => r.coverage)?.coverage;
    if (coverage) {
      const missing = coverage.items.filter(item => !item.present).length;
      notes.push(
        '原資料と設計で共通する数値・指定語 ' +
          coverage.items.length +
          ' 件のうち ' +
          (coverage.items.length - missing) +
          ' 件が回答に含まれています。文意や数値の対応関係は原資料と照合してください。'
      );
    }
    if (s.plan.improvements?.includes('headings'))
      changes.push('見出しに番号を付け、冒頭だけでも各節を区別できるようにしました。');
    if (s.plan.improvements?.includes('reading'))
      changes.push('本文の語句と数値を保ち、長い文の区切りに改行を入れました。');
    const issues = (s.reportSources?.repairs ?? []).flatMap(e => e.issues ?? []);
    const verified = new Set(
      [...s.reports, ...(s.userChecks ?? [])].filter(check => check.ok).map(check => check.name)
    );
    const passed = new Set(issues.filter(name => verified.has(name))).size;
    if (passed) changes.push('前回までに未達だった検査のうち、' + passed + ' 件が今回の検査に合格しました。');
  }
  const ratings = tested ? qualityRatings(s) : [];
  const mobile = !!(
    artifact &&
    complete &&
    preview?.mobile &&
    preview.rev === s.rev &&
    preview.iteration === s.iteration
  );
  const visible: Record<string, string> = {
    controlText: '操作欄の小さい文字を拡大しました。',
    touch: '小さな画面で操作欄を押しやすくしました。',
    focusRing: 'キーボード操作時に選択位置を見つけやすくしました。'
  };
  const edits = (observer.improvements ?? []).filter(
    e =>
      e.accepted &&
      e.iteration <= s.iteration &&
      e.mobileBefore !== undefined &&
      e.mobileBefore > 0 &&
      e.mobileBefore < e.iteration &&
      e.proposal.actions?.some(a => visible[a])
  );
  const comparison =
    mobile && edits.length
      ? {
          iteration: edits[0].mobileBefore!,
          description: edits
            .flatMap(e => (e.proposal.actions ?? []).map(a => visible[a]))
            .filter(Boolean)
            .join('')
        }
      : undefined;
  return {
    scope,
    goal,
    steps,
    notes,
    rows,
    changes,
    ratings,
    kind: delivery?.kind,
    answer: !!(complete && writing),
    ...(complete && delivery?.file ? {file: delivery.file} : {}),
    ...(complete && delivery?.downloads ? {downloads: delivery.downloads} : {}),
    preview: !!(artifact && complete && preview?.rev === s.rev && preview.iteration === s.iteration),
    mobile,
    ...(comparison ? {comparison} : {})
  };
}

// Older checkpoints only contain the answers. Use their own counts, never
// the final run state, when exporting a report at an earlier point in time.
export function briefFor(report: Report): Brief {
  if (report.brief) return report.brief;
  const {manager: m, observer: o} = report;
  const rows = [
    [
      '検査',
      o.fixed.passed + ' / ' + o.fixed.total,
      o.fixed.total ? o.fixed.failures.join('、') || 'すべて合格' : '未確定'
    ]
  ];
  if (o.user.total)
    rows.push(['利用者の操作を再現', o.user.passed + ' / ' + o.user.total, o.user.failures.join('、') || 'すべて合格']);
  return {
    scope: m.scope,
    goal: m.scope + 'について、保存された記録をまとめました。',
    steps: [],
    notes: [],
    rows,
    changes: [],
    preview: false
  };
}
