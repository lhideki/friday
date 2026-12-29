import type {Answer, Research} from '../../contracts/index.ts';

export interface Link {
  url: string;
  start: number;
  end?: number;
}

// The writer receives a bounded title. Count Unicode code points in the
// same way during the transfer and in the subsequent attribution check.
export function sourceTitle(title: string) {
  return Array.from(title).slice(0, 80).join('');
}

// Compare only a short, complete assertion on the same line. Retain the
// subject and every qualifier. Do not infer what a paraphrase means.
function preceding(text: string, start: number) {
  const line = text
    .slice(Math.max(0, start - 512), start)
    .split(/\r?\n/)
    .at(-1)!
    .trim();
  if (line.length > 360) return '';
  return line
    .replace(/^(?:[-+*•]|\d{1,9}[.)])\s+/, '')
    .replace(/(?:\[[^\][\n]*\]\(|[<(\x60*~_]+)$/, '')
    .trim()
    .replace(/(?:出典|参照元|引用元|source)\s*[:：]?\s*$/i, '')
    .trim();
}

// Strip only a recognized attribution, on the same line as the source.
// Keep the full assertion (including any qualification) for comparison.
function following(text: string, end: number) {
  const rest = text.slice(end, end + 430).split(/\r?\n/, 1)[0];
  const match = /^[」』”）)>]? *(?:によると|によれば|によりますと|では|には|[:：\t]) *[、,]? *(.+)$/u.exec(rest);
  const claim = match?.[1].trim() ?? '';
  return claim.length <= 360 && /^[\p{L}\p{N}]{2}/u.test(claim) ? claim : '';
}

// A short title can be a word or even a single character. Require a
// boundary and an attribution or a delimited reference, never a substring.
function namedSource(text: string, titles: Set<string>) {
  for (const title of titles) {
    for (let start = text.indexOf(title); start >= 0; start = text.indexOf(title, start + title.length)) {
      if (start && /[\p{L}\p{N}_]$/u.test(text.slice(Math.max(0, start - 2), start))) continue;
      const end = start + title.length;
      if (following(text, end)) return true;
      if (!/^[\p{L}\p{N}_]/u.test(text.slice(end, end + 2)) && /[\p{L}\p{N}]{2}/u.test(preceding(text, start)))
        return true;
    }
  }
  return false;
}

function polarity(sentence: string) {
  const line = sentence
    .replace(/^[•*-]\s+/, '')
    .replace(/[。.]\s*$/, '')
    .trim();
  if (/[。!?！？「」“”\x60"<>]|https?:|[.]\s|\bnot (?:only|necessarily)\b/i.test(line)) return;
  const need = /^(.{4,}(?:は|が))(必要|不要)(?:です|だ)$/.exec(line);
  if (need) return {key: 'need/' + need[1], positive: need[2] === '必要'};
  const can = /^(.{5,})(できます|できません)$/.exec(line);
  if (can) return {key: 'can/' + can[1], positive: can[2] === 'できます'};
  const must = /^(.{4,}) must (not )?(.+)$/.exec(line);
  if (must && !/\b(?:not|never|must)\b/i.test(must[1] + ' ' + must[3]))
    return {key: JSON.stringify([must[1], must[3]]), positive: !must[2]};
  return;
}

function annotated(report: Research, {start, end}: Research['citations'][number]) {
  const span = report.text.slice(start, end).trim();
  if (/^\[\d+\]$/.test(span) || span.includes('://')) return preceding(report.text, start);
  // An annotation may cover only part of a condition.
  if (start && !/[。\n]/.test(report.text[start - 1])) return '';
  if (end !== report.text.length && !/^[。.\n]/.test(report.text.slice(end))) return '';
  return span.length <= 360 ? span : '';
}

// The annotations locate claims in the search summary, not in the
// original publication. No page is fetched, and no raw claim is logged.
export function citationReview(reports: Research[], text: string, links: Link[], sections: Answer['sections'] = []) {
  const evidence = new Map<string, Set<boolean>>();
  const assertions = new Set<string>();
  const titles = new Set<string>();
  for (const report of reports) {
    for (const citation of report.citations) {
      for (const title of [citation.title, sourceTitle(citation.title ?? '')])
        if (title?.trim()) titles.add(title.trim());
      const claim = polarity(annotated(report, citation));
      if (!claim) continue;
      assertions.add(claim.key);
      const key = JSON.stringify([citation.url, claim.key]);
      const values = evidence.get(key) ?? new Set<boolean>();
      values.add(claim.positive);
      evidence.set(key, values);
    }
  }
  let mapped = 0,
    compared = 0,
    reversed = 0;
  for (const link of links) {
    let sentence = preceding(text, link.start);
    // A numbered bibliography may bind the URL to an earlier marker.
    const marker = /^(\[\d+\])[:：]?$/.exec(sentence)?.[1];
    if (marker) {
      const first = text.indexOf(marker);
      const second = text.indexOf(marker, first + marker.length);
      if (second >= 0 && /^[:：]?\s*$/.test(text.slice(second + marker.length, link.start)))
        sentence = preceding(text, first);
    }
    // Markdown destinations end just before the closing parenthesis.
    // A two-column row can also place the source in the first cell.
    if (!sentence && link.end) sentence = following(text, link.end);
    if (!/[\p{L}\p{N}]{2}/u.test(sentence) || /^https?:/i.test(sentence)) continue;
    mapped++;
    const claim = polarity(sentence);
    if (!claim) continue;
    const values = evidence.get(JSON.stringify([link.url, claim.key]));
    if (values?.size !== 1) continue;
    compared++;
    if (!values.has(claim.positive)) reversed++;
  }
  // A request to identify sources need not require URLs. A named source
  // supplies a reference, but cannot count as a polarity comparison.
  const named = !links.length && namedSource(text, titles);
  // Only flag an isolated, recognizable assertion. A multi-sentence
  // section or cross-reference cannot be resolved by this local check.
  const unlinked = sections.filter(({heading, body}) => {
    if (body.length > 360 || /[\r\n\[\]]|https?:\/\//i.test(heading + body)) return false;
    const claim = polarity(body);
    const source = heading.trim().replace(/^(?:出典|参照元|引用元|source)\s*[:：]\s*/i, '');
    return (
      claim &&
      assertions.has(claim.key) &&
      !titles.has(source) &&
      !namedSource(heading, titles) &&
      !namedSource(body, titles)
    );
  }).length;
  return {mapped, named, links: links.length, compared, reversed, unlinked};
}
