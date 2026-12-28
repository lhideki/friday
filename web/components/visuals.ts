import type {Metrics, Plan, Report, RunEvent} from '../../src/contracts/index.ts';
import {
  costChart,
  fundingLabel,
  intervalChart,
  progressChart,
  ratingChart,
  roleCostDonut,
  roleCostShare,
  testChart
} from '../../src/shared/charts.ts';
import type {Trace} from '../../src/shared/coordination.ts';
import {concurrentGroups} from '../../src/shared/coordination.ts';
import {initialEstimate, money, percent, ratingRows, replayMetrics} from '../../src/shared/metrics.ts';
import {roleLabel, roleName} from '../../src/shared/roles.ts';
import {$, make} from '../dom.ts';
import type {Frame, Seek} from '../fleet/types.ts';

type Chart = {svg: string; label: string};

// Estimates and reservation ceilings describe the same work. Keep the
// estimate separate so it is never added to the stacked budget breakdown.
export function renderForecast(root: HTMLElement, plan: Plan | null, compact = false) {
  const quote = plan?.budgetEstimate ?? plan?.budgetProjection;
  root.hidden = !quote;
  root.replaceChildren();
  if (!quote || !plan) return;
  const {initial, retry} = quote,
    cap = plan.config.budget;
  const planned = initial + retry,
    extra = cap - planned;
  const design = !!plan.budgetProjection;
  const label = plan.local
    ? '外部モデル使用料'
    : design
      ? '計画用の概算'
      : plan.tasks.some(t => t.quality && !t.model)
        ? '初回の参考額'
        : plan.catalog.live
          ? '初回の推定費用'
          : '初回の模擬費用';
  if (!compact) {
    const total = make('span', label, 'forecast-total');
    total.append(make('b', money(design ? planned : initialEstimate(plan))));
    root.append(total);
  }
  const plot = make('span', '', 'forecast-plot'),
    key = make('span', '', 'forecast-key'),
    bar = make('span', '', 'forecast-bar');
  const item = (text: string, value: number, style: string) => {
    const entry = make('span', text + ' ', style);
    entry.append(make('b', money(value)));
    key.append(entry);
    const part = make('span', '', style);
    part.style.flexGrow = String(value);
    bar.append(part);
  };
  item(design ? '初回の概算' : '初回の予約額', initial, 'initial');
  if (retry) item('修正・再検査の目安', retry, 'retry');
  if (extra > 0) item('未配分', extra, 'spare');
  if (extra < 0) {
    const limit = make('span', '', 'forecast-limit');
    limit.style.left = (100 * cap) / planned + '%';
    bar.append(limit);
    key.append(make('span', '合計が設定上限を ' + money(-extra) + ' 上回ります。', 'warn'));
  }
  bar.ariaHidden = 'true';
  plot.append(bar, key);
  root.append(plot);
  if (!compact) root.append(make('span', '内訳 ↗', 'forecast-link'));
}

function chartNode(chart: Chart) {
  const doc = new DOMParser().parseFromString(chart.svg, 'image/svg+xml');
  return document.importNode(doc.documentElement, true);
}

function card(name: string, chart: Chart | undefined, hint: string, action?: () => void) {
  const panel = make(action ? 'button' : 'section', '', 'chart-card');
  panel.append(make('strong', name));
  if (chart) panel.append(chartNode(chart));
  else panel.append(make('span', '記録を待っています', 'empty-chart'));
  panel.append(make('small', hint + (action ? ' ↗' : '')));
  if (action) panel.onclick = action;
  return panel;
}

// Unlike a scaled SVG, this list keeps its actual font size as roles join.
// Every bar uses the same total and every dollar amount remains visible.
function roleCostCard(rows: Metrics['roles'], hint: string) {
  const panel = make('section', '', 'chart-card role-cost-card');
  panel.append(make('strong', '役割別の費用'));
  if (!rows?.length) panel.append(make('span', '記録を待っています', 'empty-chart'));
  else {
    const items = rows.toSorted((a, b) => b.cost - a.cost);
    const total = items.reduce((sum, row) => sum + row.cost, 0);
    const list = make('span', '', 'role-cost-list');
    list.setAttribute('role', 'img');
    list.setAttribute(
      'aria-label',
      '役割別費用。' +
        items.map(r => roleLabel(r.role) + ' ' + roleCostShare(r.cost, total) + ' ' + money(r.cost)).join('、')
    );
    for (const [i, {role, cost}] of items.entries()) {
      const row = make('span', '', 'role-cost-row');
      const label = make('span', '', 'role-cost-label');
      label.append(make('b', role));
      const name = roleName(role);
      if (name !== role) label.append(make('span', name, 'role-cost-name'));
      const track = make('span', '', 'role-cost-track');
      const bar = make('span', '', 'role-cost-bar' + (i ? '' : ' highest'));
      bar.style.width = (total ? (100 * cost) / total : 0) + '%';
      track.append(bar);
      const value = make('span', '', 'role-cost-value');
      value.append(
        make('span', roleCostShare(cost, total), 'role-cost-share'),
        make('span', money(cost), 'role-cost-amount')
      );
      row.append(label, track, value);
      list.append(row);
    }
    panel.append(list);
  }
  panel.append(make('small', hint));
  return panel;
}

export function renderMetrics(
  root: HTMLElement,
  frame: Frame,
  seen: RunEvent[],
  openReport: (() => void) | undefined,
  showNode: (id: string) => void
) {
  const {current, plan, completed, pool} = frame;
  root.hidden = !seen.length || !plan.tasks.length;
  if (!current || root.hidden) {
    root.replaceChildren();
    return;
  }
  const metrics =
    frame.report?.seq === current.seq && frame.report.metrics ? frame.report.metrics : replayMetrics(seen);
  const index = [...root.children].findIndex(el => el === document.activeElement);
  const used = percent(current.total, plan.config.budget);
  const progress = progressChart(completed, plan.tasks.length, Object.values(pool).flat().length);
  const tests = metrics.tests ?? [],
    last = tests.at(-1);
  const caption = last ? '固定検査と利用者評価の合計' : '検査後に合格数を表示します';
  const owner = frame.nodes.lead ? 'lead' : 'observer';
  const measured = concurrentGroups(frame.trace?.workers ?? []).sort((a, b) => b.peak - a.peak)[0];
  const middle = plan.local
    ? [
        card(
          '計算時間の重なり',
          intervalChart(measured),
          measured ? '最大 ' + measured.peak + ' 個体で計算' : '計算後に表示します',
          () => showNode('observer')
        ),
        card(
          '作業の引き渡し',
          progressChart(
            frame.trace.links.filter(row => row.rev === current.rev).length,
            plan.tasks.reduce((n, t) => n + t.deps.length, 0),
            null
          ),
          '参照元を下の履歴で確認できます'
        )
      ]
    : [
        card('累積費用', costChart(metrics.costs), '予算の ' + used + ' を使用', () => showNode('observer')),
        card('役割別の費用', roleCostDonut(metrics.roles), '合計 ' + money(current.total), openReport)
      ];
  root.replaceChildren(
    card('作業の進捗', progress, '担当と作業の内訳', () => showNode(owner)),
    ...middle,
    card('反復ごとの合格数', testChart(tests), caption, openReport)
  );
  const target = root.children[index];
  if (target instanceof HTMLElement) target.focus({preventScroll: true});
}

const channels: Record<string, string> = {
  assignment: '担当への指示',
  aggregates: '集計値',
  assessment: '所見',
  spec: '仕様',
  ui: '画面設定',
  store: '保存項目',
  research: '調査結果',
  draft: '原稿',
  findings: '分析結果',
  support: '助言・査読',
  inspection: '確認結果',
  peer: '相互査読',
  team: 'チーム共有',
  topic: '購読通知',
  self: '同じ個体',
  delegate: '代表への共有',
  direct: '成果の共有',
  review: '評価',
  verify: '検証依頼',
  delegation: '委譲'
};
const priorityNames: Record<string, string> = {repair: '修正', review: '確認', advice: '助言', work: '作業'};

export function renderCoordination(root: HTMLElement, trace: Trace, seek: Seek) {
  const {links, receipts, batches, workers, issues, messages = [], dispatches = []} = trace;
  const [summary, body] = root.children;
  body.replaceChildren();
  root.hidden = !links.length && !batches.length && !workers.length && !issues.length && !dispatches.length;
  if (root.hidden) return;
  const stats = ['連携の記録', '成果物の参照 ' + links.length + ' 件'];
  if (batches.length) stats.push('生成 API 最大同時 ' + trace.peak + ' 個体(実測)');
  if (workers.length) stats.push('ローカル計算 最大同時 ' + trace.workerPeak + ' 個体');
  if (messages.length)
    stats.push('通知の受信 ' + messages.filter(m => m.recipient).length + ' / ' + messages.length + ' 件');
  if (issues.length) stats.push('要確認 ' + issues.length + ' 件');
  summary.textContent = stats.join('　·　');
  const grid = make('div', '', 'chart-grid');
  for (const group of [...concurrentGroups(workers), ...concurrentGroups(batches)].sort((a, b) => a.batch - b.batch)) {
    if (group.calls.length < 2) continue;
    const kind = group.calls[0].thread ? 'ローカル計算' : '生成 API';
    grid.append(
      card(
        group.batches.map(n => 'E' + n).join(' + ') + '　' + kind + ' · 最大 ' + group.peak + ' 個体',
        intervalChart(group),
        group.calls.map(c => c.task + ' ' + c.instance).join(' / ') + ' · 重複 ' + group.parallelMs + ' ms',
        () => seek(group.batch)
      )
    );
  }
  if (grid.childElementCount) body.append(grid);
  if (workers.length || batches.length)
    body.append(
      make(
        'small',
        '最大同時数はここまでに処理が重なった個体数の実測値です。前の結果を待つ作業や、同じ個体の作業は順に進みます。生成 API は呼び出しから使用量の記録まで、ローカル計算はスレッドの起動から応答までを集計します。'
      )
    );
  for (const issue of issues) body.append(make('p', issue.reason, 'warn'));
  if (dispatches.length) {
    const list = make('div', '', 'trace-links');
    body.append(
      make('h4', '優先キューの開始順'),
      make('small', '前提がそろった作業から、優先度と待機回数に応じて開始します。'),
      list
    );
    for (const row of dispatches) {
      const link = make(
        'button',
        'E' +
          row.seq +
          ' ' +
          row.task +
          ' ' +
          row.instance +
          ' · ' +
          priorityNames[row.kind] +
          ' · 優先度 ' +
          row.priority +
          (row.wait ? ' · 待機 ' + row.wait + ' 回' : '') +
          ' ↗',
        'subtle'
      );
      link.onclick = () => seek(row.seq);
      list.append(link);
    }
  }
  if (messages.length) {
    const list = make('div', '', 'trace-links');
    body.append(
      make('h4', '通知の送受信'),
      make('small', '成果への参照を渡します。実際に生成に使った情報はモデルへの引き渡し欄で確認できます。'),
      list
    );
    for (const row of messages) {
      const link = make(
        'button',
        'E' +
          row.sent +
          ' ' +
          row.from +
          ' → ' +
          row.to +
          ' · ' +
          (channels[row.kind] ?? row.kind) +
          (row.recipient ? ' · E' + row.recipient + ' で受信' : ' · 受信記録なし') +
          ' ↗',
        'subtle'
      );
      link.onclick = () => seek(row.recipient ?? row.sent);
      list.append(link);
    }
  }
  if (trace.exchanges?.length) {
    const list = make('div', '', 'trace-links');
    body.append(make('h4', '編成ごとの合流確認'), make('small', '担当と成果物の照合をこの端末で行います。'), list);
    for (const row of trace.exchanges) {
      const groups = row.branches.map(b => b.group + '(' + b.tasks.join('・') + ')').join(' / ');
      const link = make('button', 'E' + row.seq + ' ' + row.text + '　' + groups + ' → ' + row.task + ' ↗', 'subtle');
      link.onclick = () => seek(row.seq);
      list.append(link);
    }
  }
  for (const [title, rows] of [
    ['生成モデルへの引き渡し', receipts],
    ['完了した成果物の参照', links]
  ] as const) {
    if (!rows.length) continue;
    const list = make('div', '', 'trace-links');
    body.append(make('h4', title), list);
    for (const row of rows) {
      const link = make(
        'button',
        'E' +
          row.source +
          ' ' +
          row.task +
          ' ' +
          row.from +
          ' → E' +
          row.recipient +
          ' ' +
          row.target +
          ' ' +
          row.to +
          ('kind' in row && typeof row.kind === 'string' ? ' · ' + (channels[row.kind] ?? row.kind) : '') +
          ' ↗',
        'subtle'
      );
      link.onclick = () => seek(row.recipient);
      list.append(link);
    }
  }
}

export function reportCharts(report: Report, seek: Seek) {
  const {observer: o, metrics} = report;
  const section = make('section', '', 'report-figures');
  const costs = make('div', '', 'chart-grid cost-grid');
  const trend = costChart(metrics?.costs);
  if (trend) costs.append(card('累積費用', trend, fundingLabel(o)));
  if (metrics?.roles?.length) costs.append(roleCostCard(metrics.roles, '役割ごとに全個体の費用を合計しました。'));
  const quality = make('div', '', 'chart-grid quality-grid');
  const tests = testChart(metrics?.tests);
  if (tests) {
    const history = metrics.tests ?? [];
    // A single check already has an exact value in the results table.
    // Keep its replay link without drawing an oversized one-bar chart.
    const test =
      history.length === 1 && report.brief?.rows.length
        ? make('section', '', 'chart-card report-test-single')
        : card('反復ごとの合格数', tests, '固定検査と利用者評価を合計しています。緑色が合格、橙色が未達です。');
    if (test.classList.contains('report-test-single')) {
      const row = history[0];
      test.append(make('strong', '反復 ' + row.iteration + ' · ' + row.passed + ' / ' + row.total + ' 件合格'));
    }
    const links = make('div', '', 'test-links');
    for (const row of metrics.tests ?? []) {
      const button = make('button', '反復 ' + row.iteration + ' の検査 ↗', 'small');
      button.title = '検査時点に移動します。';
      button.onclick = () => {
        $('reportDialog').close();
        seek(row.seq);
      };
      links.append(button);
    }
    test.append(links);
    quality.append(test);
  }
  const ratings = ratingRows(report),
    rating = ratingChart(ratings);
  if (rating) {
    const view = card(
      report.brief?.answer ? '読みやすさの目安' : '使いやすさの目安',
      rating,
      (ratings.some(r => r.before != null && r.before !== r.score) ? '丸印は改善前、棒は現在の評価です。' : '') +
        '合否とは別の模擬評価です。' +
        (o.improvementTarget !== undefined && o.improvementTarget > ratings[0].threshold
          ? '予算に余裕があれば ' + o.improvementTarget + ' 点を目安に改善します。'
          : '')
    );
    view.classList.add('rating-card');
    for (const row of ratings) {
      const item = make('p');
      item.append(
        make(
          'b',
          row.aspect +
            '　' +
            (row.before != null && row.before !== row.score ? row.before + ' → ' : '') +
            row.score +
            ' 点　'
        ),
        document.createTextNode(row.evidence)
      );
      view.append(item);
      if (row.proposal) view.append(make('p', '改善案　' + row.proposal, 'warn'));
    }
    quality.append(view);
  }
  if (quality.childElementCount) section.append(make('h3', '検査と改善の結果'), quality);
  for (const change of o.improvements ?? []) {
    const row = make('div', '', 'quality-entry');
    const source = make('button', '反復 ' + change.iteration + ' ↗', 'small');
    source.onclick = () => {
      $('reportDialog').close();
      seek(change.source);
    };
    row.append(source, make('p', change.proposal.reason + ' ' + change.outcome), make('b', '＋' + money(change.cost)));
    section.append(row);
  }
  if (o.qualityStop && o.qualityStop !== o.improvements?.at(-1)?.outcome)
    section.append(make('p', o.qualityStop, 'dim'));
  return {section, costs};
}
