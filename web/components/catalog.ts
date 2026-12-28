import type {DashboardInfo} from '../../src/contracts/index.ts';
import {configureRoles, roleLabel} from '../../src/shared/roles.ts';
import {$, link, table} from '../dom.ts';
import {systemLabel} from '../fleet/model-details.ts';
import {apiLabel} from '../fleet/observatory.ts';

export function renderCatalog(info: DashboardInfo, strategyLabels: Record<string, string>) {
  configureRoles(info.taxonomy.roles);
  $('reportSummary').querySelector('strong')!.textContent = roleLabel('Reporter');
  $('observerSummary').querySelector('strong')!.textContent = roleLabel('Observer');
  $('reporterLabel').textContent = roleLabel('Reporter') + ' · 実行レポート';
  for (const [id, structure] of Object.entries(info.taxonomy.structures)) {
    strategyLabels[id] = structure.name;
    if (![...$('strategy').options].some(o => o.value === id)) $('strategy').add(new Option(structure.name, id));
  }
  const c = info.live,
    d = c?.discovery;
  const old = $('engine').value;
  $('engine').replaceChildren(c ? new Option('LLM · 自動選択', 'live') : new Option('モック', 'mock'));
  if (c) {
    for (const m of c.models) if (!m.decisionOnly) $('engine').add(new Option(m.id, 'id:' + m.id));
  }
  $('engine').value = old;
  if (!$('engine').value) $('engine').value = c ? 'live' : 'mock';
  $('refreshCatalog').hidden = !d;
  $('availability').textContent = !c
    ? 'API キーは未設定です。'
    : d?.error ||
      (d ? '取得 ' + d.count + ' 件 · ' + new Date(d.checkedAt).toLocaleString('ja-JP') : '登録済み') +
        ' · System 2 候補 ' +
        c.models.length +
        ' 件 · 単価は100万トークンあたり USD(' +
        c.version +
        ')です。適性は Friday の初期評価です。';
  table(
    'table',
    [
      'モデル',
      '応答方式',
      'effort の範囲',
      '対応入力',
      'Web 検索',
      '品質',
      '適性',
      '入力',
      'キャッシュ読取',
      '出力',
      '文脈長'
    ],
    (c?.models || []).map(m => [
      m.reference ? link(m.id, m.reference) : m.id,
      m.systems?.map(systemLabel).join(' / '),
      m.decisionOnly ? '判定専用' : m.efforts?.join(' / ') || '提供元の既定',
      (m.inputs || ['text']).join(' / '),
      m.webSearch ? '対応' : '—',
      m.quality,
      m.skills?.map(id => info.taxonomy.modelSkills[id] || id).join('、'),
      m.input,
      m.cached,
      m.output,
      m.context?.toLocaleString()
    ])
  );
  table(
    'statistics',
    ['担当', '能力', 'モデル', 'API', 'effort', '合格 / 件数', '平均応答', '平均入力 / 出力', '再試行'],
    info.history.map(h => [
      (info.taxonomy.agents[h.agent] ? roleLabel(info.taxonomy.agents[h.agent].role) + ' · ' : '') + h.agent,
      h.cap,
      h.model,
      apiLabel(h.api),
      h.effort ?? '—',
      h.passed + ' / ' + h.count,
      h.avgMs + ' ms',
      (h.input ?? '—') + ' / ' + (h.output ?? '—'),
      h.retries
    ])
  );
  $('unavailable').textContent = d?.groups
    ? '自動選択の対象外　' +
      Object.entries(d.groups)
        .map(([name, n]) => name + ' ' + n + '件')
        .join(' · ') +
      (d.excluded?.length ? '。このキーで取得できなかった登録モデル　' + d.excluded.join('、') : '')
    : '';
}
