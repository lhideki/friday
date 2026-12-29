import type {
  Answer,
  Artifacts,
  Comparison,
  ObserverReport,
  Report,
  ReportActivity,
  Research,
  Table
} from '../contracts/index.ts';
import {costChart, fundingLabel, ratingChart, roleChart, testChart} from '../shared/charts.ts';
import {documentProse} from '../shared/document-prose.ts';
import {escapeMarkdown, escapeMarkup} from '../shared/markup.ts';
import {apiNames, ratingRows, money as usd} from '../shared/metrics.ts';
import {roleLabel} from '../shared/roles.ts';
import {answerLayout, authoredDocument, reportLayout, type ReportPart} from '../shared/report-layout.ts';
import {briefFor} from './report-content.ts';

type TextBlock = {kind: 'text'; value: string; style: string};
type Bar = {label: string; amount: string; ratio: number; peak: boolean};
type Figure = {kind: 'figure'; caption: string; src: string; style: string; bars?: Bar[]};
export type ReportBlock =
  | TextBlock
  | Figure
  | ({kind: 'table'} & Table)
  | {kind: 'list' | 'flow'; items: string[]}
  | {kind: 'citation'; title: string; url: string};
interface ReportSection {
  id: string;
  heading: string;
  blocks: ReportBlock[];
  evidenceId?: string;
}
const previews: Record<string, string> = {
  screen: './preview.png',
  mobile: './mobile.png',
  before: './mobile-before.png'
};

const source = (n?: number) => (n ? 'E' + String(n).padStart(3, '0') : '判定前');
const uri = (type: string, data: string | Uint8Array) =>
  'data:image/' + type + ';base64,' + Buffer.from(data).toString('base64');
const text = (value: string, style = 'body'): TextBlock => ({kind: 'text', value, style});
const prose = (value: string): ReportBlock[] =>
  documentProse(value).map(block => (block.kind === 'text' ? text(block.value) : block));
const table = (columns: string[], rows: string[][]): ReportBlock => ({kind: 'table', columns, rows});
const figure = (caption: string, src: string, style: string): Figure => ({kind: 'figure', caption, src, style});
const graphic = (image: {svg: string; label: string}, style: string) =>
  figure(image.label, uri('svg+xml', image.svg), style);

// This image is generated from the ledger, including for missions without
// an application screenshot. It contains no untrusted markup or input text.
function spendingChart({budget, spent, reserved, remaining, questionCost = 0}: ObserverReport) {
  const parts: [string, number, string][] = [
    ['使用済み', spent, '#08766B'],
    ['予約中', reserved, '#C26C18']
  ];
  if (questionCost) parts.push(['質問分', questionCost, '#5954AF']);
  parts.push(['残額', Math.max(0, remaining), '#CBD8E5']);
  let x = 20;
  const total = Math.max(1, budget, spent + reserved + questionCost);
  const marks = parts
    .map(([label, value, color], i) => {
      const width = (value / total) * 920;
      const bar = '<rect x="' + x + '" y="18" width="' + width + '" height="20" fill="' + color + '"/>';
      x += width;
      return (
        bar +
        '<g transform="translate(' +
        (20 + (i * 930) / parts.length) +
        ',65)"><circle cy="-6" r="6" cx="7" fill="' +
        color +
        '"/><text x="22" y="1">' +
        label +
        ' ' +
        usd(value) +
        '</text></g>'
      );
    })
    .join('');
  return uri(
    'svg+xml',
    '<svg xmlns="http://www.w3.org/2000/svg" width="960" height="88" viewBox="0 0 960 88">' +
      '<rect width="960" height="88" rx="10" fill="#F0F5F8"/><g fill="#213347" font-family="sans-serif" font-size="18">' +
      marks +
      '</g></svg>'
  );
}

function comparisonChart({title, items, scale}: Comparison, style = 'comparison') {
  const max = Math.max(...items.map(i => i.value));
  const range = scale ?? (max || 1);
  const height = items.length * 41 + 24;
  // Labels can come from user-supplied CSV. Only text nodes contain labels,
  // all coordinates are local numeric values and the palette is fixed.
  const bars = items.map(({name, value}) => ({
    label:
      Array.from(name)
        .slice(0, 12)
        .join('')
        .replace(/[\x00-\x1f]/g, ' ') + (Array.from(name).length > 12 ? '…' : ''),
    amount: value.toLocaleString('ja-JP', {maximumFractionDigits: 6}),
    ratio: value / range,
    peak: value === max
  }));
  const shapes = bars
    .map(({label, amount, ratio, peak}, i) => {
      const fill = peak ? '#08766B' : '#4D7696';
      return (
        '<g transform="translate(16,' +
        (i * 41 + 12) +
        ')"><text y="25">' +
        escapeMarkup(label) +
        '</text>' +
        '<rect x="249" y="8" height="20" rx="3" width="455" fill="#E2EBF1"/>' +
        '<rect x="249" y="8" height="20" rx="3" width="' +
        455 * ratio +
        '" fill="' +
        fill +
        '"/>' +
        '<text x="924" y="25" text-anchor="end">' +
        escapeMarkup(amount) +
        '</text></g>'
      );
    })
    .join('');
  const image = uri(
    'svg+xml',
    '<svg xmlns="http://www.w3.org/2000/svg" width="960" height="' +
      height +
      '" viewBox="0 0 960 ' +
      height +
      '">' +
      '<rect width="960" height="' +
      height +
      '" fill="#F4F8FA" rx="8"/><g fill="#203a51" font-size="18" font-family="sans-serif">' +
      shapes +
      '</g></svg>'
  );
  return {...figure(title, image, style), bars};
}

function previewImage(bytes: unknown) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 24 || bytes.length > 4 * 1024 * 1024) return;
  const png = Buffer.from(bytes);
  if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || png.subarray(12, 16).toString() !== 'IHDR') return;
  if (png.readUInt32BE(16) > 4096 || png.readUInt32BE(20) > 4096) return;
  return uri('png', png);
}

function researchSection(report: Report, files: Artifacts): ReportSection | null {
  const blocks: ReportBlock[] = [],
    simulated = [];
  for (const {name} of report.manager.researchFiles ?? []) {
    if (!/^research-[1-3]\.json$/.test(name) || !Object.hasOwn(files, name)) continue;
    let data: Research;
    try {
      data = JSON.parse(String(files[name]));
    } catch {
      continue;
    }
    if (!data || typeof data.text !== 'string' || !Array.isArray(data.citations)) continue;
    const perspective = String(data.perspective ?? '調査結果').slice(0, 120);
    if (!report.live || data.mock) {
      simulated.push(perspective);
      continue;
    }
    blocks.push(text(perspective + ' [' + name.replace('.json', '') + ']', 'heading'));
    blocks.push(text(data.text.slice(0, 16000)));
    const links = new Set();
    for (const c of data.citations) {
      if (typeof c?.url !== 'string' || c.url.length > 2048 || !URL.canParse(c.url)) continue;
      const url = new URL(c.url);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || links.has(url.href)) continue;
      links.add(url.href);
      blocks.push({kind: 'citation', title: String(c.title || url.host).slice(0, 240), url: url.href});
    }
  }
  if (simulated.length)
    blocks.push(text(simulated.join('、') + 'の調査を模擬しました。引用できる外部資料はありません。'));
  return blocks.length ? {id: 'research', heading: report.live ? '調査結果と出典' : '模擬調査の範囲', blocks} : null;
}

// A common document structure preserves the same evidence, step numbers,
// links and values in the downloadable Markdown and the printable PDF.
export function reportDocument(report: Report, files: Artifacts = {}, activity?: ReportActivity) {
  const {manager: m, observer: o} = report;
  const brief = briefFor(report);
  const complete = report.status === 'completed' && !report.doubts.length;
  const mode = report.local
    ? 'この端末で計算しました。外部モデルの使用料はかかりません。'
    : report.live
      ? '費用は提供元の単価に基づく推計です。'
      : 'モックの使用量と料金は合成値です。' + (m.searches ? 'Web 検索と出典確認も模擬しています。' : '');
  const sections: ReportSection[] = [];
  const add = (id: string, heading: string, ...blocks: ReportBlock[]) => sections.push({id, heading, blocks});
  if (report.opinions?.length)
    add(
      'opinions',
      '監査と総括',
      ...report.opinions.map(o =>
        text(
          roleLabel(o.role) + ' · 反復 ' + o.iteration + (o.model ? '(' + o.model + ')' : '') + '　' + o.note,
          o.skipped ? 'note' : 'body'
        )
      )
    );
  if (report.retained)
    add('retained', '直前の合格版', text(report.retained.text + '(' + source(report.retained.source) + ')'));
  if (((complete && brief.answer) || report.retained?.format === 'text') && files['answer.json']) {
    const answer: Answer = JSON.parse(String(files['answer.json']));
    const blocks = [text(answer.summary)];
    if (answer.simulated && !answer.previewOnly && !answer.convert)
      blocks.push(text('モックで作成した下書きです。外部の事実確認は行っていません。', 'note'));
    add('answer-body', answer.title + ' [answer]', ...blocks);
    sections.at(-1)!.evidenceId = 'answer';
    for (const part of answerLayout(answer)) {
      if (part === 'prose') {
        add(
          'answer-detail',
          '結果の説明',
          ...answer.sections.flatMap(section => [
            text(section.heading, 'heading'),
            ...(answer.file || answer.convert ? [text(section.body)] : prose(section.body))
          ])
        );
      } else if (part === 'preview') {
        const {rows, columns, count} = answer.preview!;
        add('data', 'データの先頭 ' + rows.length + ' 行(全 ' + count + ' 行)', table(columns, rows));
        sections.at(-1)!.evidenceId = 'answer-preview';
      } else if (part === 'comparison') {
        add('data', answer.comparison!.title, comparisonChart(answer.comparison!));
        sections.at(-1)!.evidenceId = 'answer-comparison';
      } else {
        const {title, columns, rows, note} = answer.table!;
        add(
          'data',
          title ?? '集計表',
          table(columns, rows),
          text(note ?? '件数は空欄を除いた値です。小数は第6位まで表示します。', 'note')
        );
        sections.at(-1)!.evidenceId = 'answer-table';
      }
    }
  }
  const picture = ((complete && brief.preview) || report.retained?.preview) && previewImage(files['preview.png']);
  const mobile = picture && !report.retained && brief.mobile && previewImage(files['mobile.png']);
  if (picture)
    add(
      'screen',
      report.retained ? '直前の合格版の画面 · 反復 ' + report.retained.iteration : '完成した画面',
      figure(
        report.retained
          ? '反復 ' + report.retained.iteration + ' の検査済み画面です。現在の反復の成果物ではありません。'
          : 'PC での表示です。内容は試験用データです。',
        picture,
        'screen'
      ),
      ...(mobile
        ? [
            figure(
              brief.kind === 'tasks' ? 'スマホでのタスク編集画面です。' : '幅390px で確認した画面です。',
              mobile,
              'mobile'
            )
          ]
        : [])
    );
  if (picture) sections.at(-1)!.evidenceId = 'capture';
  if (brief.steps.length) add('guide', '使い始めるには', {kind: 'list', items: brief.steps});
  const research = complete && researchSection(report, files);
  if (research) sections.push(research);
  add(
    'checks',
    '確認結果',
    table(['確認したこと', '合格 / 全件', '結果'], brief.rows),
    ...brief.changes.map(line => text(line, 'change'))
  );
  const checkHistory = report.metrics?.tests ?? [];
  const singleCheck = checkHistory.length === 1 && brief.rows.length ? checkHistory[0] : undefined;
  const tests = singleCheck ? undefined : testChart(checkHistory, 'paper');
  const ratings = ratingRows(report);
  const scores = ratingChart(ratings, 'paper');
  if (tests || scores || singleCheck)
    add(
      'quality',
      '検査と改善の結果',
      ...(tests ? [graphic(tests, 'tests')] : []),
      ...(singleCheck
        ? [
            text(
              '反復 ' +
                singleCheck.iteration +
                ' · ' +
                singleCheck.passed +
                ' / ' +
                singleCheck.total +
                ' 件合格(' +
                source(singleCheck.seq) +
                ')'
            )
          ]
        : []),
      ...(scores ? [graphic(scores, 'ratings')] : [])
    );
  const details = [];
  if (scores) {
    details.push(text('点数は模擬評価の目安です。高いほど迷いが少ないと推定します。合否とは別に扱います。', 'note'));
    if (o.improvementTarget !== undefined && o.improvementTarget > ratings[0].threshold)
      details.push(
        text(
          '優先して改善する基準は ' +
            ratings[0].threshold +
            ' 点です。残予算があるときは ' +
            o.improvementTarget +
            ' 点を目安に追加の改善を検討します。',
          'note'
        )
      );
    for (const r of ratings)
      details.push(text(r.aspect + '　' + r.evidence + (r.proposal ? ' 改善案　' + r.proposal : ''), 'note'));
  }
  for (const item of o.improvements ?? [])
    details.push(
      text(
        '反復 ' + item.iteration + '　' + item.proposal.reason + ' ' + item.outcome + ' 追加費用 ' + usd(item.cost),
        'change'
      )
    );
  if (o.qualityStop && o.qualityStop !== o.improvements?.at(-1)?.outcome) details.push(text(o.qualityStop, 'note'));
  if (details.length) add('observations', '評価の根拠と対応', ...details);
  const before = mobile && brief.comparison && previewImage(files['mobile-before.png']);
  if (before && mobile && brief.comparison && before !== mobile)
    add(
      'screens',
      'スマホ画面の改善前と改善後',
      text(brief.comparison.description + 'どちらも画面幅390pxでの検査結果です。', 'note'),
      figure('改善前 · 反復 ' + brief.comparison.iteration, before, 'before'),
      figure('改善後 · 反復 ' + report.iteration, mobile, 'mobile')
    );
  const notes = [...report.doubts, ...brief.notes];
  if (notes.length) add('notes', 'ご利用時の注意点', ...notes.map(line => text(line, 'note')));
  const budget: ReportBlock[] = [
    text(
      '予算上限 ' +
        usd(o.budget) +
        '　使用済み ' +
        usd(o.spent) +
        '　予約中 ' +
        usd(o.reserved) +
        '　残額 ' +
        usd(o.remaining)
    )
  ];
  if (o.experiment) budget.push(text(o.experiment.text + '(' + source(o.experiment.source) + ')', 'note'));
  if (o.questionCost)
    budget.push(text('この時点の質問費と質問の予約 ' + usd(o.questionCost) + ' を残額から差し引いています。'));
  if (o.budget > 0) budget.push(figure('予算の使用状況', spendingChart(o), 'chart'));
  const trend = costChart(report.metrics?.costs, 'paper');
  const roles = roleChart(report.metrics?.roles, 'paper');
  if (trend) budget.push(text(fundingLabel(o), 'note'), graphic(trend, 'trend'));
  if (roles) budget.push(graphic(roles, 'roles'));
  const usage = Object.entries(o.byApi ?? {});
  if (usage.length)
    budget.push(
      table(
        ['用途', 'API', '回数', 'トークン', '推計費用'],
        usage.map(([api, row]) => [
          api === 'decisions' ? '判定' : api === 'responses' && m.searches ? '生成・Web 調査' : '生成',
          apiNames[api] ?? api,
          String(row.count),
          String(row.input + row.output),
          usd(row.cost)
        ])
      )
    );
  budget.push(text(mode, 'note'));
  if (!report.local || o.budget || o.spent || o.reserved) add('cost', '費用と残予算', ...budget);
  const manager = [
    text(m.question, 'question'),
    text(m.answer),
    text(
      '参加 ' +
        m.participants +
        ' 個体 / 残作業の推計 ' +
        usd(m.remainingEstimate) +
        (m.progress ? ' / 進捗の根拠 ' + source(m.progress) : ''),
      'note'
    )
  ];
  if (m.delegated) manager.push(text('実行基盤が Manager の回答を担当しました。', 'note'));
  if (m.repair) manager.push(text('修正案　' + m.repair.tasks.join('、') + ' / 必要な予約額 ' + usd(m.repair.ceiling)));
  if (m.joinPolicy) manager.push(text(m.joinPolicy, 'note'));
  if (m.joined?.length) manager.push(text('途中参加　' + m.joined.join('、'), 'note'));
  if (m.remaining.length) manager.push(text('未完了　' + m.remaining.join('、')));
  if (m.outputs.length) manager.push(text('成果物　' + m.outputs.join('、')));
  add('manager', roleLabel('Manager') + ' · 進捗の確認 ' + source(m.source), ...manager);
  add(
    'observer',
    roleLabel('Observer') + ' · 検査と予算の確認 ' + source(o.source),
    text(o.question, 'question'),
    text(o.answer),
    ...[...o.fixed.failures, ...o.user.failures].map(line => text('未達　' + line))
  );
  if (report.repairs?.length)
    add(
      'repairs',
      '修正の経緯',
      ...report.repairs.map(e =>
        text((e.evidence ? source(e.evidence) + ' → ' : '') + source(e.source) + '　' + (e.text ?? e.issues.join('、')))
      )
    );
  if (o.interventions.length)
    add('funding', '予算への介入', ...o.interventions.map(e => text(source(e.source) + '　' + e.text)));
  const layout = reportLayout(report);
  const sectionParts: Record<string, ReportPart> = {
    'answer-body': 'result',
    'answer-detail': 'result',
    data: 'result',
    retained: 'result',
    screen: 'result',
    guide: 'result',
    screens: 'comparison',
    checks: 'checks',
    quality: 'quality',
    observations: 'quality',
    research: 'research',
    notes: 'notes',
    opinions: 'opinions'
  };
  sections.sort(
    (a, b) => layout.parts.indexOf(sectionParts[a.id] ?? 'audit') - layout.parts.indexOf(sectionParts[b.id] ?? 'audit')
  );
  const authored = authoredDocument(report);
  if (authored) {
    const composed: ReportSection[] = [];
    for (const [i, section] of authored.sections.entries()) {
      const reference = text('根拠：' + section.sources.join('、'), 'note');
      let blocks: ReportBlock[];
      if (section.kind === 'asset') {
        const id = section.asset === 'screen' ? 'capture' : 'answer-' + section.asset;
        const index = sections.findIndex(candidate => candidate.evidenceId === id);
        if (index < 0) continue;
        blocks = sections.splice(index, 1)[0].blocks;
      } else if (section.kind === 'chart') {
        blocks = [
          comparisonChart(
            {title: section.heading + ' (' + section.unit + ')', items: section.items},
            'authored-chart-' + i
          ),
          table(
            ['項目', '値 (' + section.unit + ')', '根拠'],
            section.items.map(item => [item.name, String(item.value), item.source])
          )
        ];
      } else if (section.kind === 'text') blocks = prose(section.body);
      else if (section.kind === 'table') blocks = [table(section.columns, section.rows)];
      else blocks = [{kind: section.kind, items: section.items}];
      composed.push({id: 'authored-' + i, heading: section.heading, blocks: [...blocks, reference]});
    }
    for (const section of sections)
      if (section.evidenceId && section.evidenceId !== 'answer') section.heading += ' [' + section.evidenceId + ']';
    if (composed.length)
      sections.unshift(
        {
          id: 'authored-intro',
          heading: '報告の前提',
          blocks: [text('Reporter が成果と調査記録から構成した文書です。原資料と照合してください。', 'note')]
        },
        ...composed
      );
  }
  if (authored) {
    const checks = sections.find(section => section.id === 'checks');
    checks?.blocks.unshift(text(report.summary, 'note'));
  }
  if (activity)
    add(
      'activity',
      activity.title,
      table(
        ['担当', '実施内容', '主な記録'],
        activity.rows.map(row => [row.name, row.summary, row.sources.map(source).join(' · ')])
      )
    );
  const stamp = source(report.seq) + ' / 仕様 v' + report.rev + ' / 反復 ' + report.iteration;
  return {
    title: authored?.title ?? brief.scope,
    subtitle: report.title,
    goal: brief.goal,
    summary: authored?.summary ?? report.summary,
    next: report.next,
    mode,
    cost: usd(o.spent),
    balance: usd(o.remaining),
    budget: usd(o.budget),
    stamp,
    id: report.id,
    strategy: report.strategy,
    live: report.live,
    local: report.local,
    layout: layout.kind,
    sections
  };
}

// Treat headings, links and images in generated prose as literal text.
// Only verified output assets and explicitly checked source URLs become links.
export function markdown(
  report: Report,
  files: Artifacts = {},
  options: {relative?: boolean; activity?: ReportActivity} = {}
) {
  const doc = reportDocument(report, files, options.activity),
    esc = escapeMarkdown;
  const lines = [
    '# ' + esc(doc.title) + ' · ' + esc(doc.subtitle),
    '',
    '**ご依頼の要約**　' + esc(doc.goal),
    '',
    '**' + esc(doc.summary) + '**',
    '',
    esc(doc.next),
    '',
    '使用済み ' + doc.cost + ' / 予算 ' + doc.budget + ' / 残額 ' + doc.balance,
    '',
    '> ' + esc(doc.mode),
    ''
  ];
  const images = new Set<string>();
  for (const section of doc.sections) {
    lines.push('## ' + esc(section.heading), '');
    for (const item of section.blocks) {
      switch (item.kind) {
        case 'table':
          lines.push(
            '| ' + item.columns.map(esc).join(' | ') + ' |',
            '| ' + item.columns.map(() => '---').join(' | ') + ' |',
            ...item.rows.map(row => '| ' + row.map(esc).join(' | ') + ' |')
          );
          break;
        case 'figure': {
          const key = 'friday-' + item.style;
          const file = previews[item.style];
          const src = file && options.relative ? file : item.src;
          lines.push('![' + esc(item.caption) + '][' + key + ']');
          images.add('[' + key + ']: ' + src);
          break;
        }
        case 'flow':
        case 'list':
          lines.push(...item.items.map((value, i) => i + 1 + '. ' + esc(value)));
          break;
        case 'citation':
          lines.push('- [' + esc(item.title) + '](<' + item.url + '>)');
          break;
        default:
          lines.push(
            item.style === 'question'
              ? '**' + esc(item.value) + '**'
              : ['answer-body', 'answer-detail'].includes(section.id) && item.style === 'body'
                ? item.value.split('\n').map(esc).join('  \n')
                : esc(item.value)
          );
      }
      lines.push('');
    }
  }
  lines.push('---', '', 'Friday · ' + esc(doc.strategy) + ' / ' + doc.stamp + ' / 実行 ID ' + doc.id, '', ...images);
  return lines.join('\n') + '\n';
}
