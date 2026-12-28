import type {Ledger, RunEvent} from '../../src/contracts/index.ts';
import {initialEstimate} from '../../src/shared/metrics.ts';
import {memberLabel, roleLabel} from '../../src/shared/roles.ts';
import {$, link, make} from '../dom.ts';
import {userChecks} from '../fleet/audit-details.ts';
import {eventLabel, members, statusLabels, usd} from '../fleet/observatory.ts';
import type {Frame} from '../fleet/types.ts';
import {answerView, downloadLink, researchReport} from './artifacts.ts';
import {retainedView} from './report.ts';

export function renderResult(seen: RunEvent[], run: string, frame: Frame) {
  const {current, status, reports} = frame;
  const result = $('result');
  result.replaceChildren();
  if (current?.reserved && ['failed', 'cancelled', 'limit', 'blocked'].includes(status))
    result.append(
      make('small', '未精算の予約額 ' + usd(current.reserved) + '。実際の請求は提供元で確認してください。', 'warn')
    );
  if (frame.report?.retained) result.append(retainedView(frame.report));
  if (status === 'completed' && current) {
    const base = '/apps/' + run + '/' + current.rev + '/' + current.iteration + '/';
    if (frame.plan.delivery?.format === 'text') {
      result.append(answerView(base, frame.plan.delivery));
      const checks = reports.filter(c => c.fuzzy);
      if (checks.length) result.append(userChecks({final: true, reader: true, checks}));
    } else if (frame.plan.delivery?.simulation)
      result.append(make('p', frame.plan.delivery.notice, 'dim'), link('模擬実行の仕様', base + 'spec.json'));
    else if (!frame.plan.researchOnly) {
      const filename = frame.report?.brief?.file ?? frame.plan.delivery?.file;
      if (filename) result.append(downloadLink(base, filename));
      result.append(link('利用手順', base + 'README.md'));
    }
    for (const node of Object.values(frame.nodes)) {
      if (node.support?.simulatedUser) result.append(userChecks(node.support));
      if (!node.task?.webSearch) continue;
      const report = node.artifacts.find(f => f.action === 'WRITE');
      if (report) result.append(researchReport(report));
    }
  }
  for (const r of reports) result.append(make('small', (r.ok ? '✓ ' : '✕ ') + r.name, r.ok ? '' : 'warn'));
  $('completed').textContent = frame.completed + '/' + frame.plan.tasks.length;
  $('policyStatus').textContent =
    {completed: 'PASS', blocked: 'HOLD', limit: 'LIMIT', failed: 'FAIL', cancelled: 'STOP'}[status] ?? '—';
  $('policyStatus').classList.toggle('warn', ['blocked', 'limit', 'failed', 'cancelled'].includes(status));
  $('eventCount').textContent = seen.length + ' events';
  $('runId').textContent = run.slice(0, 8);
  $('download').hidden = !run;
  $('download').href = '/api/runs/' + run + '/audit';
}

export function renderCounters(frame: Frame, follow: boolean, atEnd: boolean, questionUsage?: Ledger) {
  const {plan, current, status} = frame;
  const scope = $('telemetryScope');
  scope.dataset.view = follow ? (current ? 'latest' : 'estimate') : 'replay';
  scope.textContent = !follow
    ? 'REPLAY · ' + eventLabel({seq: current?.seq ?? 0}) + ' 時点'
    : current
      ? 'LATEST · ' + eventLabel(current) + ' · ' + statusLabels[status]
      : 'ESTIMATE · 推定結果';
  $('telemetryLatest').hidden = follow;
  const prior = plan.config.planning;
  const input = current?.inputTotal ?? prior?.usage.reduce((n, row) => n + row.input, 0) ?? 0;
  const output = current?.outputTotal ?? prior?.usage.reduce((n, row) => n + row.output, 0) ?? 0;
  const spent = current?.total ?? prior?.spent ?? 0;
  $('inputTokens').textContent = input.toLocaleString();
  $('outputTokens').textContent = output.toLocaleString();
  $('totalTokens').textContent = (input + output).toLocaleString();
  $('time').textContent = ((current?.ms || 0) / 1000).toFixed(2) + ' s';
  const latest = follow && current && atEnd;
  const questions = latest ? (questionUsage?.spent ?? 0) : (current?.questionCost ?? 0);
  const held = latest ? (questionUsage?.held ?? 0) : (current?.questionHeld ?? 0);
  $('cost').textContent = usd(spent + questions - held);
  $('balance').textContent = usd(plan.config.budget - spent - questions - (current?.reserved || 0));
  $('modeBadge').textContent = plan.local
    ? 'LOCAL · ローカル計算'
    : plan.catalog.live
      ? 'LIVE · 実モデル'
      : 'MOCK · 仮データ';
  $('modeBadge').classList.toggle('live', !!(plan.local || plan.catalog.live));
  $('costLabel').textContent = plan.local
    ? '外部モデル使用料'
    : plan.catalog.live
      ? plan.searches
        ? '推計推論費・検索料'
        : '推計推論費'
      : '模擬コスト';
  if (questions > held) $('costLabel').textContent += '(質問費含む)';
  $('scope').textContent = plan.local
    ? 'LOCAL · この端末で計算します。外部送信はありません。'
    : plan.catalog.live
      ? 'LIVE · 費用は推論単価' + (plan.searches ? 'と検索料' : '') + 'に基づく推計です。'
      : 'MOCK · モデル応答、使用量、料金は合成値です。';
  $('scope').textContent += '　通信線を選ぶと、受け渡した成果物を確認できます。';
  $('status').textContent = (!follow ? '再生 / ' : '') + statusLabels[status];
  $('status').className =
    'pill ' + (status === 'running' || status === 'completed' ? 'live' : status === 'ready' ? '' : 'warn');
  $('iteration').textContent = 'LOOP ' + String(current?.iteration || 1).padStart(2, '0');
  const agents = members(plan);
  const officers = (plan.officers ?? []).filter(
    o =>
      !o.reading ||
      (o.reading.target === 'answer' &&
        plan.config.finalReview === 'independent' &&
        !agents.some(a => a.id === o.reading?.instance))
  );
  $('instances').hidden = !agents.length;
  const activeAgents = Object.values(frame.pool).flat();
  $('instances').textContent =
    (plan.tasks.length ? 'エージェント ' : '編成例 ') +
    agents.length +
    ' 個体' +
    (frame.scales.length ? ' · 稼働中 ' + activeAgents.length : '') +
    (officers.length ? ' · 共通担当 ' + officers.length + ' 個体' : '');
  $('instances').title = [
    ...agents.map(a => memberLabel(a) + '　' + a.tasks.join(' + ')),
    ...officers.map(o => '共通担当　' + roleLabel(o.role))
  ].join('\n');
}

export function renderUpdates(frame: Frame, showNode: (id: string) => void) {
  const {plan, current, status, nodes} = frame;
  const observation = frame.observations.at(-1);
  const intervention = frame.interventions.at(-1);
  $('fundingSummary').hidden = !intervention;
  if (intervention)
    $('fundingMessage').textContent = '介入 ' + frame.interventions.length + ' 件 · ' + intervention.text;
  const admitted = Object.values(nodes).filter(n => n.task?.join);
  const declined = frame.joins
    .map(e => e.review)
    .filter(r => r != null)
    .filter(r => !r.approved && !admitted.some(n => n.role === r.request.role));
  $('joinSummary').hidden = !admitted.length && !declined.length;
  $('joinSummary').replaceChildren(
    ...admitted.map(n => {
      const item = make(
        'button',
        '＋ ' +
          n.title +
          (n.instance?.count && n.instance.count > 1
            ? ' ' + n.instance.ordinal + '/' + n.instance.count + ' · ' + n.instance.behavior
            : '') +
          ' 途中参加 ↗',
        'admitted'
      );
      item.title = n.task?.join?.reason ?? '';
      item.onclick = () => showNode(n.id);
      return item;
    }),
    ...declined.map(e => {
      const item = make('button', roleLabel(e.request.role) + ' 見送り ↗');
      item.title = e.reason ?? '';
      item.onclick = () => showNode('observer');
      return item;
    })
  );
  const changed = Object.values(nodes).filter(n => n.changes.length);
  $('effortSummary').hidden = !changed.length;
  $('effortSummary').replaceChildren(
    ...changed.map(node => {
      const event = node.changes.at(-1)!;
      const text = [node.changes[0].previousEffort, ...node.changes.map(e => e.effort)]
        .map(v => v ?? '既定')
        .join(' → ');
      const link = make('button', event.task + ' · effort ' + text + ' ↗');
      link.title = node.title + ' · ' + event.text;
      link.onclick = () => showNode(node.id);
      return link;
    })
  );
  $('observerSummary').hidden = !observation;
  if (observation?.advice) {
    $('observerSummary').dataset.decision = observation.advice.decision;
    $('observerMessage').textContent = '反復 ' + observation.iteration + ' · ' + observation.text;
  }
  const estimate = plan.budgetProjection
    ? '計画用概算 ' + usd(plan.budgetProjection.recommended)
    : plan.budgetEstimate
      ? '初回見積 ' + usd(initialEstimate(plan))
      : '見積もり不可';
  $('reason').textContent =
    plan.reason +
    '　/　' +
    (current
      ? '仕様 v' + current.rev + ' · ' + (plan.local ? 'LOCAL' : plan.catalog.live ? 'LIVE' : 'MOCK')
      : estimate);
  $('notice').textContent =
    plan.issues.join(' / ') || (['failed', 'limit', 'blocked'].includes(status) ? (current?.text ?? '') : '');
}
