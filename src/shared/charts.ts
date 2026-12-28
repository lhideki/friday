import type {Metrics, ObserverReport, Rating} from '../contracts/index.ts';
import {escapeMarkup as esc} from './markup.ts';
import type {MeasuredBatch} from './coordination.ts';
import {money, percent} from './metrics.ts';
import {roleLabel, roleName} from './roles.ts';

type Mode = keyof typeof palettes;

// The same data scale is used on screen and in exported figures. Only
// numeric measurements and escaped labels enter SVG, with no external refs.
const palettes = {
  dark: {
    ink: '#e9f2ff',
    muted: '#aabbd1',
    grid: '#2a394d',
    fill: '#59d8c9',
    soft: '#14343e',
    blue: '#82b4fa',
    gold: '#ffc07c',
    pink: '#f2a7cf'
  },
  paper: {
    ink: '#163349',
    muted: '#405f75',
    grid: '#dbe7ed',
    fill: '#00776b',
    soft: '#e3f3ef',
    blue: '#356ab0',
    gold: '#ad560a',
    pink: '#ae477e'
  }
};

const n = (v: number) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : 0);
const text = (x: number, y: number, s: unknown, color: string, size = 13, anchor = 'start', weight = 500) =>
  '<text x="' +
  n(x) +
  '" y="' +
  n(y) +
  '" fill="' +
  color +
  '" font-size="' +
  size +
  '" font-weight="' +
  weight +
  '" text-anchor="' +
  anchor +
  '">' +
  esc(s) +
  '</text>';
const rect = (x: number, y: number, w: number, h: number, color: string, r = 3) =>
  '<rect x="' +
  n(x) +
  '" y="' +
  n(y) +
  '" width="' +
  Math.max(0, n(w)) +
  '" height="' +
  n(h) +
  '" rx="' +
  r +
  '" fill="' +
  color +
  '"/>';
const line = (x1: number, y1: number, x2: number, y2: number, color: string, thickness = 1) =>
  '<line x1="' +
  n(x1) +
  '" y1="' +
  n(y1) +
  '" x2="' +
  n(x2) +
  '" y2="' +
  n(y2) +
  '" stroke="' +
  color +
  '" stroke-width="' +
  thickness +
  '"/>';
const dot = (x: number, y: number, r: number, color: string) =>
  '<circle cx="' + n(x) + '" cy="' + n(y) + '" r="' + r + '" fill="' + color + '"/>';
function chart(width: number, height: number, label: string, content: string) {
  return {
    label,
    svg:
      '<svg xmlns="http://www.w3.org/2000/svg" width="' +
      width +
      '" height="' +
      height +
      '" viewBox="0 0 ' +
      width +
      ' ' +
      height +
      '" role="img" aria-label="' +
      esc(label) +
      '" font-family="system-ui,sans-serif"><title>' +
      esc(label) +
      '</title>' +
      content +
      '</svg>'
  };
}

export function intervalChart(group?: MeasuredBatch) {
  if (!group?.calls.length) return;
  const p = palettes.dark;
  const calls = group.calls.toSorted((a, b) => a.start - b.start);
  const start = calls[0].start,
    span = Math.max(1, ...calls.map(c => c.end - start));
  const x = (ms: number) => 42 + ((ms - start) * 224) / span;
  let body = text(42, 13, '0 ms', p.muted, 11) + text(266, 13, span + ' ms', p.muted, 11, 'end');
  const height = 27 + calls.length * 22;
  for (const dx of [42, 154, 266]) body += line(dx, 19, dx, height - 5, p.grid);
  calls.forEach((c, i) => {
    const y = 25 + 22 * i;
    body +=
      text(2, y + 10, c.task, p.ink, 12) +
      rect(x(c.start), y, Math.max(1, x(c.end) - x(c.start)), 12, i % 2 ? p.blue : p.fill);
  });
  return chart(
    272,
    height,
    '最大同時 ' +
      group.peak +
      ' 個体。' +
      calls.map(c => c.task + ' ' + (c.start - start) + ' から ' + (c.end - start) + ' ms').join('、'),
    body
  );
}

export function progressChart(done: number, total: number, active: number | null, mode: Mode = 'dark') {
  const c = palettes[mode],
    fraction = total ? Math.min(1, done / total) : 0;
  const description = active == null ? '成果物の参照' : '稼働中　' + active + ' 個体';
  const ring = (ratio: number, color: string) =>
    '<circle r="37" cx="52" cy="52" fill="none" stroke="' +
    color +
    '" stroke-width="9" pathLength="100" stroke-dasharray="' +
    n(100 * ratio) +
    ' 100" transform="rotate(-90 52 52)"/>';
  return chart(
    245,
    104,
    '完了 ' + done + ' / ' + total + ' 件、' + description,
    ring(1, c.grid) +
      ring(fraction, c.fill) +
      text(52, 58, Math.floor(fraction * 100) + '%', c.ink, 19, 'middle', 700) +
      text(114, 43, done + ' / ' + total + ' 件', c.ink, 22, 'start', 650) +
      text(114, 70, description, c.muted, 14)
  );
}

export function roleCostShare(cost: number, total: number) {
  if (!total) return '—';
  const share = (100 * cost) / total;
  if (share > 0 && share < 0.1) return '<0.1%';
  return share.toLocaleString('ja-JP', {maximumFractionDigits: 1}) + '%';
}

// Keep the overview in the original 318 × 108 chart box. A readable legend
// has at most four categories; the detailed report retains every exact value.
export function roleCostDonut(rows: Metrics['roles']) {
  if (!rows?.length) return;
  const c = palettes.dark;
  const items = rows.toSorted((a, b) => b.cost - a.cost);
  const total = items.reduce((sum, row) => sum + row.cost, 0);
  const positive = items.filter(row => row.cost > 0);
  const groups =
    positive.length <= 4
      ? positive.map(row => ({...row, other: false}))
      : [
          ...positive.slice(0, 3).map(row => ({...row, other: false})),
          {
            role: 'その他 (' + (positive.length - 3) + ')',
            cost: positive.slice(3).reduce((sum, row) => sum + row.cost, 0),
            other: true
          }
        ];
  const colors = [c.fill, c.blue, c.gold, c.pink];
  const label =
    '役割別費用の構成比。合計 ' +
    money(total) +
    '。' +
    items
      .map(row => roleLabel(row.role) + ' ' + roleCostShare(row.cost, total) + ' (' + money(row.cost) + ')')
      .join('、');
  let offset = 0;
  let body = '<circle cx="53" cy="54" r="37" fill="none" stroke="' + c.grid + '" stroke-width="15"/>';
  for (const [i, group] of groups.entries()) {
    const share = (100 * group.cost) / total;
    const color = group.other ? '#718397' : colors[i];
    body +=
      '<circle class="role-cost-slice" cx="53" cy="54" r="37" fill="none" stroke="' +
      color +
      '" stroke-width="15" pathLength="100" stroke-dasharray="' +
      share +
      ' ' +
      (100 - share) +
      '" stroke-dashoffset="' +
      -offset +
      '" transform="rotate(-90 53 54)"/>';
    offset += share;
    const y = 54 - ((groups.length - 1) * 24) / 2 + i * 24;
    const name = Array.from(group.role);
    const short = name.length > 17 ? name.slice(0, 16).join('') + '…' : group.role;
    body +=
      rect(110, y - 7, 9, 9, color) +
      text(126, y + 2, short, c.ink, 12, 'start', 600) +
      text(315, y + 2, roleCostShare(group.cost, total), c.ink, 13, 'end', 650);
  }
  body +=
    text(53, 52, total ? '構成比' : '費用なし', c.muted, 11, 'middle') +
    text(53, 66, items.length + '役割', c.ink, 11, 'middle', 600);
  return chart(318, 108, label, body);
}

export function costChart(costs: Metrics['costs'], mode: Mode = 'dark') {
  if (!costs?.length) return;
  const c = palettes[mode],
    sum = costs[costs.length - 1][1],
    top = Math.max(1, sum);
  const x = (i: number) => 10 + (294 * i) / costs.length;
  const y = (amount: number) => 83 - (57 * amount) / top;
  let d = 'M10 83';
  costs.forEach(([, amount], i) => {
    d += ' H' + n(x(i + 1)) + ' V' + n(y(amount));
  });
  return chart(
    316,
    108,
    '精算 ' + costs.length + ' 回、累積費用 ' + money(sum),
    [26, 54, 83].map(v => line(10, v, 304, v, c.grid)).join('') +
      '<path d="' +
      d +
      ' V83 H10 Z" fill="' +
      c.soft +
      '"/><path d="' +
      d +
      '" fill="none" stroke="' +
      c.fill +
      '" stroke-width="2.5" stroke-linejoin="round"/>' +
      dot(304, y(sum), 4, c.fill) +
      text(10, 16, money(sum), c.ink, 16, 'start', 650) +
      text(304, 15, '累積額', c.muted, 12, 'end') +
      text(10, 102, '開始', c.muted, 12) +
      text(304, 102, '精算 ' + costs.length + ' 回', c.muted, 12, 'end')
  );
}

export function roleChart(rows: Metrics['roles'], mode: Mode = 'dark') {
  if (!rows?.length) return;
  const c = palettes[mode],
    items = rows.toSorted((a, b) => b.cost - a.cost);
  const max = Math.max(1, items[0].cost);
  const labels = items.map(r => roleLabel(r.role) + ' ' + money(r.cost));
  const paper = mode === 'paper',
    width = paper ? 660 : 318,
    left = paper ? 195 : 106,
    span = paper ? 340 : 117;
  const pitch = 31,
    height = Math.max(100, items.length * pitch + 6);
  const bars = items
    .map(({role, cost}, i) => {
      const y = (height - pitch * items.length) / 2 + i * pitch;
      return (
        text(0, y + 11, role, c.ink, 11, 'start', 600) +
        text(0, y + 24, roleName(role), c.muted, 10) +
        rect(left, y + 9, span, 11, c.grid) +
        rect(left, y + 9, (span * cost) / max, 11, i ? c.blue : c.fill) +
        text(width - 2, y + 19, money(cost), c.ink, 12, 'end', 600)
      );
    })
    .join('');
  return chart(width, height, '役割別費用。' + labels.join('、'), bars);
}

export function testChart(tests: Metrics['tests'], mode: Mode = 'dark') {
  if (!tests?.length) return;
  const c = palettes[mode],
    w = 308 / tests.length;
  const height = 61 / Math.max(1, ...tests.map(t => t.total));
  const labels = tests.map(
    t => '反復 ' + t.iteration + ' ' + t.passed + '/' + t.total + ' 件合格' + (t.reverted ? '・不採用' : '')
  );
  const bars = tests
    .map(({passed, total, iteration, reverted}, i) => {
      const x = 4 + w * (i + 0.5),
        bar = Math.min(88, w * 0.64);
      return (
        rect(x - bar / 2, 82 - total * height, bar, total * height, c.gold) +
        rect(x - bar / 2, 82 - passed * height, bar, passed * height, reverted ? c.muted : c.fill) +
        text(x, 76 - total * height, passed + '/' + total, c.ink, 13, 'middle', 650) +
        text(x, 102, reverted ? '見送り' : '反復 ' + iteration, c.muted, 12, 'middle')
      );
    })
    .join('');
  return chart(316, 108, labels.join('、'), line(4, 82, 312, 82, c.grid) + bars);
}

export function ratingChart(rows: Rating[] | undefined, mode: Mode = 'dark') {
  if (!rows?.length) return;
  const compact = mode === 'dark',
    c = palettes[mode],
    width = compact ? 378 : 660,
    base = compact ? 8 : 176,
    length = compact ? 362 : 332;
  const step = compact ? 44 : 34;
  const position = (value: number) => base + (value * length) / 100;
  const labels = rows.map(r => r.aspect + ' ' + (r.before != null ? r.before + ' 点から ' : '') + r.score + ' 点');
  const bars = rows
    .map((r, i) => {
      const y = (compact ? 30 : 15) + i * step,
        prior = r.before != null && r.score !== r.before;
      const ty = compact ? y - 15 : y + 6;
      return (
        text(4, ty, r.aspect, c.ink, 16) +
        rect(base, y - 6, length, 12, c.grid, 6) +
        rect(base, y - 6, position(r.score) - base, 12, r.suggested ? c.gold : c.fill, 6) +
        line(position(r.threshold), y - 10, position(r.threshold), y + 10, c.ink, 1.5) +
        (prior ? dot(position(r.before!), y, 6, c.ink) + dot(position(r.before!), y, 3, c.soft) : '') +
        text(width - 4, ty, (prior ? r.before + ' → ' : '') + r.score + ' 点', c.ink, 17, 'end', 650)
      );
    })
    .join('');
  const y = rows.length * step + 15,
    threshold = rows[0].threshold;
  return chart(
    width,
    y + 5,
    '使いやすさの目安。' + labels.join('、') + '。改善の基準 ' + rows[0].threshold + ' 点。',
    bars +
      (threshold > 15 ? text(base, y, '0', c.muted, 13, 'start') : '') +
      text(
        position(threshold),
        y,
        '基準 ' + threshold,
        c.muted,
        13,
        threshold < 13 ? 'start' : threshold > 87 ? 'end' : 'middle'
      ) +
      (threshold < 85 ? text(position(100), y, '100', c.muted, 13, 'end') : '')
  );
}

export function fundingLabel(observer: Pick<ObserverReport, 'budget' | 'spent'>) {
  return '予算 ' + money(observer.budget) + ' の ' + percent(observer.spent, observer.budget) + ' を使用しました。';
}
