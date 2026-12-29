import type {Page} from 'playwright';
import type {Check, FuzzyPolicy, Rating, Section} from '../../contracts/index.ts';
import {documentProse, editDocumentProse} from '../../shared/document-prose.ts';

// A point is a heuristic degree of ease, never a probability or a human vote.
// Keep fixed pass/fail checks independent of this evidence.
const clamp = (n: number) => Math.max(0, Math.min(1, n));
const ramp = (x: number, low: number, high: number) => clamp((x - low) / (high - low));

export const improvements: Record<string, string> = {
  focusRing: 'キーボードで移動したときに、選択中の操作欄を太い輪郭で示します。',
  controlText: '狭い画面の小さい操作文字を拡大し、横にはみ出さないことを再確認します。',
  reading: '長い文を意味の区切りで改行し、内容を保ったまま読みやすくします。',
  headings: '見出しの先頭に番号を付け、狭い画面でも区別できるようにします。',
  touch: '狭い画面の操作欄を広げ、押しやすくします。'
};

// Overlapping memberships retain ambiguous cases near a boundary. The
// displayed label is the strongest membership; ties prefer the middle.
export function degree(ease: number) {
  const score = Math.round(clamp(ease) * 100);
  const difficult = Math.max(0, 100 - 2 * score),
    easy = Math.max(0, 2 * score - 100);
  const mixed = 100 - difficult - easy;
  const label = difficult > mixed ? '迷いやすい' : easy > mixed ? '迷いにくい' : '少し迷う';
  return {score, label, membership: {difficult, mixed, easy}};
}

function assessment(
  policy: FuzzyPolicy,
  aspect: string,
  ease: number,
  evidence: string,
  trials: Rating['trials'],
  action?: string
): Rating {
  const rating = degree(ease);
  const suggested = rating.score < policy.threshold;
  return {
    aspect,
    ...rating,
    threshold: policy.threshold,
    evidence,
    trials,
    suggested,
    ...(rating.score < 100 && action ? {action, proposal: improvements[action]} : {})
  };
}

// Use the delivered document in preference to the earlier reading of a
// draft. Both observations remain in the event log with their own source.
export function qualityRatings(state: {reports?: Check[]; userChecks?: Check[]}): Rating[] {
  const byAspect = new Map<string, Rating>();
  for (const {fuzzy} of [...(state.userChecks ?? []), ...(state.reports ?? [])])
    if (fuzzy) byAspect.set(fuzzy.aspect, fuzzy);
  return [...byAspect.values()];
}

// Vary conditions in a stable order so a second pass uses exactly the same
// probes as the first one. No mission text or user data enters a scenario.
export const widths = [320, 360, 412, 375, 430];

export async function measureTouch(page: Page, width: number) {
  await page.setViewportSize({width, height: 844});
  return page.evaluate(() => {
    const rects = [...document.querySelectorAll('button,select,input,textarea,nav a')]
      .filter(el => el.getClientRects().length && !('disabled' in el && el.disabled))
      .map(el =>
        (
          (el instanceof HTMLInputElement && el.type === 'checkbox' && el.closest('label')) ||
          el
        ).getBoundingClientRect()
      );
    const minSide = rects.length ? Math.floor(Math.min(...rects.map(r => Math.min(r.width, r.height)))) : 0;
    const fits =
      document.documentElement.scrollWidth <= innerWidth &&
      rects.length > 0 &&
      rects.every(r => r.left >= 0 && r.right <= innerWidth);
    return {width: innerWidth, minSide, fits};
  });
}

export function touchRating(policy: FuzzyPolicy, trials: {width: number; minSide: number; fits: boolean}[]) {
  const min = Math.min(...trials.map(t => t.minSide));
  const fit = trials.filter(t => t.fits).length;
  // Use the least accessible target, not the average size of all buttons.
  const ease = Math.min(ramp(min, 28, 48), fit / trials.length);
  return assessment(
    policy,
    '押しやすさ',
    ease,
    '操作欄の最小辺は ' +
      min +
      'px です。' +
      trials.length +
      ' 種類の画面幅のうち ' +
      fit +
      ' 種類で画面に収まりました。',
    trials,
    'touch'
  );
}

// Measure the delivered page, not the presence of a CSS declaration. The
// same probes run before and after an edit, including on non-task apps.
export async function controlRatings(page: Page, policy: FuzzyPolicy, checks: Check[]) {
  const trials = [];
  for (const width of widths.slice(0, policy.trials)) {
    await page.setViewportSize({width, height: 844});
    const sample = await page.evaluate(() => {
      const controls = [...document.querySelectorAll('button,select,input:not([type=checkbox]),textarea,nav a')].filter(
        el => el.getClientRects().length && !('disabled' in el && el.disabled)
      );
      if (!controls.length) return;
      const size = Math.min(...controls.map(el => parseFloat(getComputedStyle(el).fontSize)));
      const fits =
        document.documentElement.scrollWidth <= innerWidth &&
        controls.every(el => {
          const r = el.getBoundingClientRect();
          return r.left >= 0 && r.right <= innerWidth;
        });
      return {width: innerWidth, size, fits};
    });
    if (sample) trials.push(sample);
  }
  if (!trials.length) return;
  const size = Math.min(...trials.map(r => r.size));
  const fit = trials.filter(r => r.fits).length;
  checks.push({
    target: 'T2',
    name: '操作欄の文字と画面幅を実測しました',
    ok: true,
    fuzzy: assessment(
      policy,
      '操作文字の読みやすさ',
      Math.min(ramp(size, 12, 16), fit / trials.length),
      '最小の文字は ' +
        size +
        'px です。' +
        trials.length +
        ' 種類の幅のうち ' +
        fit +
        ' 種類で操作欄が画面に収まりました。',
      trials,
      'controlText'
    )
  });
  await page.keyboard.press('Tab');
  const focus = await page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return;
    const style = getComputedStyle(el);
    return {
      width: parseFloat(style.outlineWidth) || 0,
      offset: parseFloat(style.outlineOffset) || 0,
      visible: el.matches(':focus-visible') && !['none', 'hidden'].includes(style.outlineStyle)
    };
  });
  if (focus)
    checks.push({
      target: 'T2',
      name: 'Tab キーで移動した先の輪郭を実測しました',
      ok: true,
      fuzzy: assessment(
        policy,
        'キーボードの選択位置',
        focus.visible ? Math.min(1, focus.width / 3) : 0,
        'Tab キーで移動した先の輪郭は ' + focus.width + 'px です。',
        [focus],
        'focusRing'
      )
    });
}

export function layoutSections(sections: Section[], presets: Record<string, string>, finalAnswer?: string) {
  const split = (line: string) => {
    if (Array.from(line).length <= 35 || /https?:\/\/|\x60|^\s{4}/i.test(line)) return line;
    const chunks = line.split(/(?<=[、，；：])|(?<=[,;:])(?=\s)/u);
    let length = 0;
    return chunks
      .map((chunk, i) => {
        length += Array.from(chunk).length;
        if (i === chunks.length - 1 || length < 14) return chunk;
        length = 0;
        return chunk + (presets.reading === 'paragraph' ? '\n\n' : '\n');
      })
      .join('');
  };
  return sections.map(({heading, body, ...metadata}, i) => ({
    heading: presets.headings
      ? (presets.headings === 'section' ? '第' + (i + 1) + '節　' : i + 1 + '. ') + heading
      : heading,
    // The requested value can be whitespace-sensitive. Use the same
    // projection when forecasting and applying a readability adjustment.
    body:
      presets.reading && !(i === 0 && finalAnswer === body)
        ? editDocumentProse(body, value =>
            value
              .split(/(?<=[。！？!?\n])|(?<=\.)(?=\s)/)
              .map(split)
              .join('')
          )
        : body,
    ...metadata
  }));
}

export function readingRating(policy: FuzzyPolicy, sections: Pick<Section, 'body'>[]) {
  // Count Unicode code points. The report contains lengths only.
  const sentences = sections
    .flatMap(s => documentProse(s.body))
    .flatMap(block => (block.kind === 'text' ? [block.value] : [...block.columns, ...block.rows.flat()]))
    .flatMap(value => value.split(/[。！？!?\n]+|(?<=\.)\s+/))
    .map(s => Array.from(s.trim()).length);
  const longest = Math.max(0, ...sentences);
  const trials = [35, 24, 48, 30, 40]
    .slice(0, policy.trials)
    .map(columns => ({columns, lines: Math.ceil(longest / columns)}));
  const ease = trials.reduce((n, t) => n + 1 - ramp(t.lines, 1, 5), 0) / trials.length;
  return assessment(
    policy,
    '文の追いやすさ',
    ease,
    '句点・改行・表のセルで区切った最長の部分は ' +
      longest +
      ' 文字です。1行あたりの文字数を変えて必要な行数を推定しました。',
    trials
  );
}

export function headingRating(policy: FuzzyPolicy, sections: Section[]) {
  const headings = sections.map(s => Array.from(s.heading.trim().normalize('NFKC')));
  const trials = [8, 12, 16, 20, 24].slice(0, policy.trials).map(columns => {
    const distinct = new Set(headings.map(h => h.slice(0, columns).join(''))).size;
    return {columns, distinct, total: headings.length};
  });
  const ease = trials.reduce((sum, t) => sum + t.distinct / Math.max(1, t.total), 0) / trials.length;
  return assessment(
    policy,
    '見出しの判別',
    ease,
    '見出し ' + headings.length + ' 件のうち、先頭8文字で区別できるのは ' + trials[0].distinct + ' 種類です。',
    trials,
    'headings'
  );
}

export function finalRatings(policy: FuzzyPolicy, sections: Section[], finalAnswer?: string) {
  const reading = readingRating(policy, sections);
  const adjusted = layoutSections(sections, {reading: 'line'}, finalAnswer);
  if (readingRating(policy, adjusted).score > reading.score)
    Object.assign(reading, {action: 'reading', proposal: improvements.reading});
  return [headingRating(policy, sections), reading];
}
