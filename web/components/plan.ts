import {describeTime} from '../../src/shared/time.ts';
import type {DashboardInfo, MissionInput, OfficerQuote, Plan} from '../../src/contracts/index.ts';
import {initialEstimate} from '../../src/shared/metrics.ts';
import {canJoin, primaryRole, roleLabel} from '../../src/shared/roles.ts';
import {$, make, table} from '../dom.ts';
import {apiLabel, usd} from '../fleet/observatory.ts';
import {renderForecast} from './visuals.ts';

type StrategyLabels = Record<string, string>;
export type LaunchInput = MissionInput & {budget: number; budgetMode: string};

function officerLabel(officer: OfficerQuote) {
  const label = roleLabel(officer.role);
  if (officer.reading) return label + (officer.reading.target === 'answer' ? ' (回答査読)' : ' (報告書査読)');
  if (officer.role !== 'Reporter') return label;
  return label + (officer.document ? ' (根拠から執筆予定)' : ' (記録から構成)');
}

export function showInference(plan: Plan, info: DashboardInfo, strategyLabels: StrategyLabels, run: string) {
  const {config: c, resolved, suggestedStrategy = resolved} = plan;
  if (plan.local) {
    $('start').textContent = '実行';
    $('start').setAttribute('aria-haspopup', 'false');
    $('provider').textContent = c.budget
      ? 'ローカル計算 · この編成では予算を設定しても外部モデルの使用料は 0 USD です。'
      : 'ローカル計算 · 外部モデルの呼び出しはありません。';
  }
  const category = info.taxonomy.concepts[plan.category.at(-1) ?? '']?.name || '一般作業';
  $('missionHint').textContent =
    category + ' · ' + (run ? '実行履歴' : plan.budgetProjection ? '計画のみ · 実行対象外' : '推定済み');
  if (plan.delivery && !plan.budgetProjection) {
    const {name, file, count, previewOnly} = plan.delivery;
    $('missionHint').textContent +=
      ' · ' +
      name +
      (count ? ' ' + count + ' 件' : '') +
      (file ? ' · ' + file : '') +
      (previewOnly ? '(モックでは担当と作業の流れを確認します)' : '');
    if (plan.delivery.notice) $('missionHint').textContent += '　' + plan.delivery.notice;
  }
  const research = plan.formation?.research;
  if (plan.researchReason)
    $('missionHint').textContent +=
      ' · Researcher ' +
      (research?.count ? (research.shared ? '兼務' : '×' + research.count) : 'なし') +
      '　' +
      plan.researchReason;
  if (c.adaptive)
    $('missionHint').textContent += plan.observer?.targetTrials
      ? '　目標に届かない場合は予算と時間の範囲で最大 ' + plan.observer.targetTrials + ' 案を試します。'
      : '　手動予算内で、改善効果が収束するまで検証します。';
  $('missionHint').textContent += '　フリート全体の時間上限は ' + c.seconds + ' 秒です。';
  if (c.planning) {
    const fee = c.planning;
    $('missionHint').textContent +=
      '　' +
      (fee.assessment
        ? 'Manager のモデル推定 · ' + fee.model + ' · effort ' + (fee.effort ?? '既定')
        : (fee.fallback ?? '端末内で再計算しました。')) +
      '　推定済み ' +
      fee.count +
      ' 回の費用 ' +
      usd(fee.spent);
  } else if (plan.estimateNotice) $('missionHint').textContent += '　' + plan.estimateNotice;
  $('iterations').placeholder = c.adaptive || c.iterations === null ? '自動で改善' : '自動';
  $('seconds').placeholder = '自動(' + c.seconds + '秒)';
  $('autoStrategy').textContent = 'Auto · ' + strategyLabels[suggestedStrategy];
  $('strategyName').textContent =
    c.mode === 'single'
      ? 'SINGLE · 共通モデル'
      : c.strategy === 'auto'
        ? 'AUTO → ' + resolved.toUpperCase()
        : resolved === 'single'
          ? 'SINGLE · 1個体で順次実行'
          : c.strategy.toUpperCase() + ' · 推奨 ' + strategyLabels[suggestedStrategy];
  $('strategyName').title =
    c.strategy === 'auto' ? plan.autoReason || plan.reason : info.taxonomy.structures[resolved].definition;
  const b = plan.budgetEstimate ?? plan.budgetProjection;
  $('budgetHint').textContent =
    c.budgetMode === 'manual'
      ? '手動' + (b ? ' · 推奨 ' + usd(b.recommended) : '上限')
      : plan.budgetProjection
        ? '自動 · 計画用概算'
        : plan.budgetEstimate
          ? '自動 · ' + plan.budgetEstimate.scope
          : '見積もり不可';
}

const roundsText = ({config: c, observer}: Plan) =>
  observer?.targetTrials
    ? '目標に向けて最大 ' + observer.targetTrials + ' 案 · 最大 ' + c.seconds + ' 秒'
    : c.adaptive
      ? '改善が収束するまで · 最大 ' + c.seconds + ' 秒'
      : c.iterations === null
        ? '反復は自動 · 最大 ' + c.seconds + ' 秒'
        : '最大 ' + c.iterations + ' 反復 · 最大 ' + c.seconds + ' 秒';

export function breakdown(plan: Plan) {
  const box = $('breakdown'),
    b = plan.budgetEstimate,
    projected = plan.budgetProjection;
  box.replaceChildren(
    make('h3', (plan.config.budgetMode === 'auto' ? '自動' : '設定済み') + '上限　' + usd(plan.config.budget))
  );
  box.append(
    make('p', 'Manager が費用を見積もります。Observer が個体別の実績と残作業を合算し、予算の超過を防ぎます。')
  );
  if (plan.delivery?.dynamic)
    box.append(
      make('p', 'AI が作成した処理を、通信なしの隔離シェルで実行します。処理の生成には推論費用がかかります。')
    );
  if (plan.observer?.adaptiveSearch)
    box.append(
      make('p', '開発用データで判定値やモデルの設定を変えて予測を比較します。最終評価用データは選択に使いません。')
    );
  if (plan.local) {
    box.append(make('p', 'この編成はローカルで処理するため、外部モデルの使用料はかかりません。'));
    if (b?.planning?.spent) box.append(make('p', 'この下書きで発生した推定費　' + usd(b.planning.spent), 'warn'));
    for (const task of plan.tasks) box.append(make('p', task.name + ' · ' + roleLabel(primaryRole(task)), 'cost-row'));
    return;
  }
  if (projected) {
    box.append(make('p', '計画用の概算です。標準作業とモデル単価から算出し、実行・予約は行いません。', 'warn'));
    for (const row of projected.rows)
      box.append(
        make(
          'p',
          row.name +
            ' / ' +
            row.model +
            (row.effort ? ' · effort ' + row.effort : '') +
            '　' +
            usd(row.cost) +
            '(入力 ' +
            row.input +
            ' · 出力 ' +
            row.output +
            ' tok' +
            (row.toolCost ? ' · 検索料 ' + usd(row.toolCost) + ' 込み' : '') +
            ')',
          'cost-row'
        )
      );
    box.append(
      make('p', '初回 ' + usd(projected.initial) + ' ＋ 修正・再統合の余裕 ' + usd(projected.retry)),
      make('h3', '計画用の推奨上限　' + usd(projected.recommended))
    );
    return;
  }
  if (b) {
    box.append(make('p', b.scope + ' · 追加要件 ' + b.changes + ' 件 · ' + roundsText(plan)));
    if (b.planning)
      box.append(make('p', 'Manager · 推定済み ' + b.planning.count + ' 回　' + usd(b.planning.spent), 'cost-row'));
    if (b.planning?.assessment?.time)
      box.append(
        make(
          'p',
          describeTime(b.planning.assessment.time) + (plan.config.autoSeconds ? '' : '　手動の時間上限を優先します。')
        )
      );
    if (b.planning?.assessment)
      box.append(
        make(
          'p',
          b.planning.assessment.budgetReason +
            (b.retry ? '　修正費は基準額の ' + b.planning.assessment.repairPercent + '% です。' : '')
        )
      );
    if (plan.observer?.targetTrials)
      box.append(
        make(
          'p',
          '開発用データで目標に届かない場合は、成績が横ばいでも別案を検証します。最終評価・監査・報告の費用を先に確保します。'
        )
      );
    else if (plan.config.adaptive)
      box.append(
        make(
          'p',
          '初回合格後も上限内で別案を試し、再検査で改善を確認できた版を採用します。次の作業の費用が不足した場合や、改善案がなくなった場合も終了します。'
        )
      );
    if (plan.observer?.extendedSearch)
      box.append(make('p', '正則化の強さを変えた予測候補も開発用データで比較します。最終評価は一度だけです。'));
    else if (plan.observer?.extended && !plan.delivery?.goals)
      box.append(
        make(
          'p',
          '予算に余裕があるため、追加検査を行います。' +
            (canJoin(plan) ? '設計の助言と利用者評価の分担も検討します。' : '初期の担当が改善と再検査を進めます。')
        )
      );
    if (plan.config.iterations === null && plan.observer)
      box.append(
        make(
          'p',
          '合格するまで、予算と時間の範囲で修正します。' +
            plan.observer.budgetPolicy.repairPatience +
            ' 回連続で進展がなければ終了します。'
        )
      );
    if (plan.delivery?.assisted && plan.config.iterations !== 1)
      box.append(make('p', '初回の精算後、残予算と反復上限の範囲で、集計結果の追加査読と再検査を検討します。'));
    for (const [id, amount] of Object.entries(b.amounts)) {
      const task = plan.tasks.find(t => t.id === id);
      if (!task) continue;
      const calls = b.calls?.[id];
      if (calls?.length) {
        box.append(make('p', task.name + '　' + usd(amount), 'cost-row'));
        for (const call of calls)
          box.append(
            make(
              'div',
              apiLabel(call.api) +
                ' · ' +
                call.model +
                (call.purpose === 'decision' ? ' · 判定' : ' · effort ' + (call.effort ?? '既定')) +
                '　' +
                usd(call.ceiling),
              'sub'
            )
          );
      } else
        box.append(
          make(
            'p',
            task.name +
              ' / ' +
              (task.model || '予算外') +
              (task.effort ? ' · effort ' + task.effort : '') +
              '　' +
              usd(amount),
            'cost-row'
          )
        );
    }
    if (b.userReview)
      box.append(
        make(
          'p',
          '利用者視点の評価　最大 ' + b.userReview.count + ' 個体 · 統合への引き渡し込み ' + usd(b.userReview.amount),
          'cost-row'
        )
      );
    for (const officer of b.officers ?? []) {
      box.append(make('p', officerLabel(officer) + '　' + usd(officer.ceiling), 'cost-row'));
      for (const call of officer.calls)
        box.append(
          make(
            'div',
            apiLabel(call.api) +
              ' · ' +
              call.model +
              (call.effort ? ' · effort ' + call.effort : '') +
              '　' +
              usd(call.ceiling),
            'sub'
          )
        );
    }
    if (plan.attachments?.length)
      box.append(
        make('p', '添付 ' + plan.attachments.length + ' 件の入力費用を含みます。画像・PDF の使用量は概算です。')
      );
    box.append(
      make('p', '初回の予約額合計 ' + usd(b.initial) + ' ＋ 修正・再統合の余裕 ' + usd(b.retry)),
      make('h3', '推奨上限　' + usd(b.recommended)),
      make('p', '推奨値は 0.0001 USD 単位で切り上げます。初回の推定費用は ' + usd(initialEstimate(plan)) + ' です。')
    );
    if (plan.config.budget < b.initial)
      box.append(make('p', '初回予約額の合計を下回ります。実行中に残額が不足すると停止します。', 'warn'));
  } else box.append(make('p', 'この編成の自動見積もりはありません。'));
  if (plan.catalog.live && plan.searches)
    box.append(make('p', 'Web 検索料と、1個体あたり検索文脈 128,000 トークン分を初回の予約額に含めます。'));
  box.append(
    make('p', plan.catalog.live ? '実際の請求額は提供元で確認してください。' : 'モックの金額は合成値です。'),
    make('p', '開始時の上限は途中介入や再編成で増額されません。', 'dim')
  );
}
export function renderComparison(p: Plan, strategyLabels: StrategyLabels) {
  if (!p.comparison) return;
  const {rows, measured, generations} = p.comparison;
  const box = $('comparison'),
    selected = rows[0];
  const label: Record<string, string> = {
    ready: '上限内',
    watch: '修正の余裕に注意',
    reserve: '初回予約に注意',
    adjust: '再配分が必要',
    blocked: '要確認'
  };
  box.hidden = false;
  box.querySelector('summary')!.textContent =
    '推定の根拠　' +
    rows.length +
    ' 構造を比較 · ' +
    strategyLabels[p.resolved] +
    ' · ' +
    (selected.issue
      ? '要確認'
      : selected.agents === 1
        ? '1 個体で順次実行'
        : selected.agents + ' 個体 / 最大 ' + selected.parallel + ' 個体が並列稼働');
  $('comparisonReason').textContent =
    (p.config.strategy === 'auto'
      ? ''
      : '指定した編成を維持します。Auto の推奨は ' + strategyLabels[p.suggestedStrategy] + ' です。') +
    p.autoReason +
    '　' +
    (p.config.planning?.assessment?.budgetReason ?? '') +
    (selected.issue ??
      (selected.status === 'adjust'
        ? '作業の予約時に設定上限を超える可能性があります。'
        : selected.status === 'reserve'
          ? '初回の予約額合計が設定上限を超えます。'
          : selected.status === 'watch'
            ? '修正の余裕を含む推奨額が上限を超えています。'
            : ''));
  const cost = (n?: number | null) => (n == null ? '—' : usd(n));
  table(
    'comparisonRows',
    ['編成方式', '初期個体', '最大並列', '検索', '初回推定', '初回予約', '修正の余裕', '推奨上限', '判定'],
    rows.map((r, i) => [
      (i ? '' : '✓ ') + strategyLabels[r.strategy],
      r.agents,
      r.parallel || '—',
      r.searches,
      cost(r.expected),
      cost(r.initial),
      cost(r.retry),
      cost(r.recommended),
      label[r.status ?? ''] ?? '—'
    ])
  );
  $('comparisonBasis').textContent =
    '各案を同じ上限 ' +
    usd(p.config.budget) +
    ' で判定しています。作業の依存関係と同時稼働上限を確認しました。' +
    (p.config.allowJoins ? '途中参加で個体数や費用は変わります。' : '選択中の編成では役割の途中参加はありません。') +
    (p.local
      ? 'ローカル計算には外部モデルの費用がかかりません。'
      : p.catalog.live
        ? '生成作業 ' +
          generations +
          ' 件のうち ' +
          measured +
          ' 件は過去の使用量も反映し、残りは登録値から推定しました。'
        : 'モックの費用は合成値です。');
}

export function renderQuote(quote: Plan, data: LaunchInput, strategyLabels: StrategyLabels) {
  const b = quote.budgetEstimate;
  if (!b) throw new Error('予算の見積もりがありません。');
  $('runDelivery').textContent =
    quote.delivery.name +
    '　' +
    quote.delivery.goal +
    (quote.delivery.notice ? '　' + quote.delivery.notice : '') +
    (quote.delivery.file ? '　保存形式　' + quote.delivery.file : '') +
    (quote.delivery.count ? '　回答は ' + quote.delivery.count + ' 件です。' : '');
  $('runEstimate').textContent = usd(initialEstimate(quote));
  renderForecast($('runForecast'), quote, true);
  $('runBudget').textContent = usd(data.budget);
  $('runTerms').textContent =
    'USD · ' +
    strategyLabels[quote.resolved] +
    ' · ' +
    roundsText(quote) +
    ' · ' +
    (data.budgetMode === 'auto' ? '予算は自動設定' : '推奨上限 ' + usd(b.recommended)) +
    (quote.config.allowJoins ? ' · 役割の途中参加を許可' : ' · 役割の途中参加なし');
  if (quote.observer?.targetTrials)
    $('runTerms').textContent +=
      '　開発用データで目標に届かない場合は、最終評価と報告の費用を確保した上で別案を試します。';
  else if (quote.config.adaptive)
    $('runTerms').textContent += '　初回合格後も上限まで追加の推論費が発生する場合があります。';
  if (quote.config.iterations === null && quote.observer)
    $('runTerms').textContent +=
      '　修正の回数は自動です。' + quote.observer.budgetPolicy.repairPatience + ' 回連続で進展がなければ終了します。';
  if (b.planning)
    $('runTerms').textContent +=
      '　上記は推定済みの ' +
      usd(b.planning.spent) +
      ' を含みます。実行に使える残額は ' +
      usd(data.budget - b.planning.spent) +
      ' です。';
  $('runOfficers').hidden = !b.officers?.length;
  $('runOfficers').textContent =
    (b.officers ?? [])
      .map(o => officerLabel(o) + ' · ' + (o.calls.at(-1)?.model ?? '—') + '(' + usd(o.expected) + ')')
      .join('、') + ' の判断も含みます。命題の指示部、編成、検査結果や進捗の要約を各担当に必要な範囲で送ります。';
  if (data.finalReview)
    $('runOfficers').textContent +=
      (data.finalReview === 'self' ? ' 自己査読' : ' 独立査読') +
      'に命題原文、受入条件、回答全文、報告書と総括' +
      (quote.searches ? '、公開調査の抜粋' : '') +
      'を送ります。' +
      (quote.config.iterations === 1 ? '修正なしです。' : '予算・時間・反復の上限内で修正と再査読は最大1回です。');
  $('runLowBudget').hidden = data.budget >= b.initial;
  const decisions = [
    ...quote.tasks.map(t => t.models?.decision).filter(d => d != null),
    ...(b.userReview?.decisions ?? []),
    ...(b.officers ?? []).flatMap(o => o.calls.filter(c => c.api === 'decisions'))
  ];
  // A model-list refresh between confirmation and launch must not enable
  // a previously unavailable endpoint.
  const decisionNames = [...new Set(decisions.map(d => d.model))].join('、');
  $('runDecisions').hidden = false;
  $('runDecisions').textContent = decisions.length
    ? 'System 1 · ' +
      decisionNames +
      '　初回の見積もりに Decisions API の判定 ' +
      decisions.length +
      ' 回分(' +
      usd(decisions.reduce((n, d) => n + d.expected, 0)) +
      ')を含みます。追加の評価・修正も予算上限内で行います。'
    : '今回の編成では Decisions API を使用せず、生成だけを行います。';
  $('runSearch').hidden = !quote.searches;
  const searchFees = quote.tasks.reduce((total, t) => total + (t.toolCost ?? 0), 0);
  const searchOwner =
    quote.resolved === 'single'
      ? roleLabel('Generalist') + ' が調査を兼務します。'
      : 'Researcher ' + quote.searches + ' 個体';
  $('runSearch').textContent = quote.searches
    ? searchOwner +
      ' · Web 検索は最大 ' +
      quote.searches +
      ' 回です。公開 Web への検索語に命題の内容が含まれます。検索料 ' +
      usd(searchFees) +
      ' とトークン費用を見積もりに含みます。'
    : '';
  const files = quote.attachments.map(f => f.name);
  $('runDestination').textContent = quote.delivery.assisted
    ? quote.catalog.source +
      ' に命題、指示、集計値と所見を送信します。添付ファイルの内容はこの端末で集計し、個別の行は送りません。'
    : quote.catalog.source +
      ' に' +
      (quote.researchOnly ? '命題と調査観点' : '命題と仕様') +
      (files.length ? '、添付 ' + files.length + ' 件(' + files.join('、') + ')' : '') +
      'を送信します。' +
      (files.length && quote.tasks.some(t => t.useSource) ? '原文を扱うため、執筆担当にも添付を渡します。' : '');
  if (
    quote.config.agentTools &&
    quote.tasks.some(t => t.agentTools && quote.catalog.models.some(m => m.id === t.model && m.tools))
  ) {
    $('runDestination').textContent += canJoin(quote)
      ? ' 必要に応じて、予算内で隔離シェルの結果や共有ツールの検査用コードもモデルに送ります。'
      : ' 必要に応じて、予算内で隔離シェルの結果もモデルに送ります。';
  }
  return decisions.length > 0;
}
