import type {Answer, Artifacts, Research, Run} from '../contracts/index.ts';
import type {AuthoredDocument, DocumentSection} from '../contracts/reports.ts';
import {line} from '../models/language.ts';
import {answerLayout} from '../shared/report-layout.ts';
import {
  attributed,
  calculate,
  chartUnit,
  directClaims,
  factsFor,
  rateClaim,
  type VerifiedCalculation
} from './measurement-evidence.ts';

export interface DocumentEvidence {
  id: string;
  label: string;
  excerpt?: string;
  asset?: 'screen' | 'comparison' | 'table' | 'preview';
}

// Only whole sentences can serve as evidence. Slicing inside a number or
// compound unit would create a different, apparently verifiable fact.
// Reserve the opening context and quantified statements first. Keep their
// source order and separate omissions so distant fragments cannot join.
const sentences = new Intl.Segmenter('ja', {granularity: 'sentence'});
function excerptOf(value: string, limit: number) {
  const text = line(value, Infinity);
  if (text.length <= limit) return text;
  const parts = Array.from(sentences.segment(text), part => part.segment);
  const kept = new Set<number>();
  // Under NFKC an ellipsis becomes periods. Keep the following number
  // separate so it cannot look like part of a decimal.
  const gap = '… ';
  let size = gap.length;
  function include(i: number) {
    // Replace one gap with its retained sentence and any remaining gaps.
    const left = i > 0 && !kept.has(i - 1);
    const right = i + 1 < parts.length && !kept.has(i + 1);
    const next = size + parts[i].length + (Number(left) + Number(right) - 1) * gap.length;
    if (next > limit) return;
    kept.add(i);
    size = next;
  }
  for (const [i, part] of parts.entries()) if (!i || /\p{Nd}/u.test(part.replace(/\[\d+\]/g, ''))) include(i);
  for (const i of parts.keys()) if (!kept.has(i)) include(i);
  const result = parts.map((part, i) => (kept.has(i) ? part : !i || kept.has(i - 1) ? gap : '')).join('');
  return /[\p{L}\p{N}]/u.test(result.replace(/\[\d+\]/g, '')) ? result.trim() : '';
}

// Give the reporting call only bounded excerpts of the deliverable it is
// reporting on, never raw attachments, tool input, prompts or source files.
// Attachment-derived answers remain local; their existing visuals can be
// selected by reference without sending the underlying values.
export function documentEvidence(s: Run, files: Artifacts): DocumentEvidence[] {
  if (!s.done.includes('T5') || !s.reports.length || [...s.reports, ...s.userChecks].some(c => !c.ok)) return [];
  const evidence: DocumentEvidence[] = [];
  const read = <T>(name: string): T | undefined => {
    try {
      return JSON.parse(String(files[name])) as T;
    } catch {
      return undefined;
    }
  };
  const hasAttachments = !!s.plan.attachments?.length;
  const answer = read<Answer>('answer.json');
  if (
    s.plan.tasks.some(task => s.done.includes(task.id) && task.files.includes('answer.json')) &&
    answer &&
    typeof answer.summary === 'string' &&
    Array.isArray(answer.sections)
  ) {
    if (!hasAttachments && !answer.simulated && !answer.previewOnly) {
      const excerpt = excerptOf(
        [answer.title, answer.summary, ...answer.sections.map(section => section.heading + '：' + section.body)].join(
          '\n'
        ),
        1600
      );
      if (excerpt) evidence.push({id: 'answer', label: '成果物本文', excerpt});
    }
    for (const part of answerLayout(answer)) {
      if (part === 'prose') continue;
      evidence.push({
        id: 'answer-' + part,
        label: {comparison: '検査済みの数値グラフ', table: '成果物の表', preview: 'データのプレビュー'}[part],
        asset: part
      });
    }
  }
  if (
    s.reportSources?.preview?.rev === s.rev &&
    s.reportSources.preview.iteration === s.iteration &&
    files['preview.png']
  )
    evidence.push({id: 'capture', label: '検査時の画面キャプチャ', asset: 'screen'});
  for (const task of s.plan.tasks.filter(t => t.webSearch && s.done.includes(t.id))) {
    const file = task.files[0];
    if (!/^research-[1-3]\.json$/.test(file)) continue;
    const research = read<Research>(file);
    if (!research || research.mock || typeof research.text !== 'string' || !Array.isArray(research.citations)) continue;
    // The original source and its citations stay in the report appendix.
    const excerpt = excerptOf(research.text, Math.floor(3600 / Math.max(1, s.plan.searches ?? 1)));
    if (excerpt) evidence.push({id: file.replace('.json', ''), label: line(research.perspective, 100), excerpt});
  }
  return evidence;
}

const safeText = (value: unknown, max: number): value is string =>
  typeof value === 'string' &&
  value.trim().length > 0 &&
  value.length <= max &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]|https?:\/\/|\b(?:sk-|Bearer\s+)/i.test(value);
const strings = (value: unknown, max: number, length: number): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.length <= max && value.every(v => safeText(v, length));

// Compare whole signed quantities, preserving units. Allow changes to spacing,
// digit width and thousands separators, but no calculations or unit conversion.
// Bare numbers in prose can be step numbers. Check them in numeric cells only.
function quantities(text: string) {
  const normalized = text
    .normalize('NFKC')
    .replaceAll('−', '-')
    .replace(/([+-])([¥$€£])/g, '$2$1')
    .replace(/(?<=\d),(?=\d{3}(?:\D|$))/g, '')
    .replace(/(?<=\d)[ \t]+(?=[十百千万億兆])/g, '')
    .trim();
  // A multiplier is part of the number. Keep mixed amounts such as
  // 1億2000万 together, so neither 1 nor 2000万 is a separate source value.
  const pattern =
    /([¥$€£]?)[ \t]{0,3}([+-]?\d+(?:\.\d+)?(?:[十百千万億兆]+\d+(?:\.\d+)?)*[十百千万億兆]*)[ \t]*(円|ドル|%|件|名|人|年|月|日|時間|時|分|秒|個|台|回|冊|社|km|kg|cm)?/gi;
  return Array.from(normalized.matchAll(pattern), ([match, currency, number, unit]) => ({
    value: currency + number + (unit ?? ''),
    number,
    measured: !!currency || !!unit || /[十百千万億兆]/.test(number),
    standalone: match === normalized
  }));
}

function supportedBy(sources: string[], evidence: DocumentEvidence[]) {
  const facts = new Set<string>();
  for (const {id, excerpt} of evidence) {
    if (!excerpt || !sources.includes(id)) continue;
    for (const q of quantities(excerpt.replace(/\[\d+\]/g, ' '))) {
      facts.add(q.value);
      facts.add(q.number);
    }
  }
  return (text: string, cell = false) =>
    quantities(text).every(q => (!q.measured && !(cell && q.standalone)) || facts.has(q.value));
}

// The model proposes content and ordering, but never paths, CSS, HTML, URLs,
// chart values or executable markup. A reference must resolve to evidence
// actually made available to that invocation. Invalid designs fall back.
export function parseDocument(value: unknown, evidence: DocumentEvidence[]): AuthoredDocument | undefined {
  if (typeof value !== 'string' || value.length > 10000 || !evidence.length) return;
  try {
    const draft = prepareDocument(value, evidence);
    if (!draft) return;
    const checked = validateSections(draft, evidence);
    return checked && {title: draft.title, summary: draft.summary, sections: checked.sections};
  } catch {
    return;
  }
}

// Verify each operation against only the supplied excerpts, independent of
// section order. Computed results can be restated in the title or summary.
function prepareDocument(value: string, evidence: DocumentEvidence[]) {
  const data = JSON.parse(value);
  if (
    !safeText(data.title, 120) ||
    !safeText(data.summary, 600) ||
    !Array.isArray(data.sections) ||
    !data.sections.length ||
    data.sections.length > 8
  )
    return;
  const parts = [];
  const results: VerifiedCalculation[] = [];
  for (const proposed of data.sections) {
    if (
      !safeText(proposed.heading, 100) ||
      !strings(proposed.sources, 6, 32) ||
      !proposed.sources.every((id: string) => evidence.some(e => e.id === id))
    )
      return;
    const selected = evidence.filter(e => proposed.sources.includes(e.id));
    const facts = factsFor(selected);
    if (!attributed(proposed.heading, facts)) return;
    let section = proposed;
    if (proposed.kind === 'text') {
      if (!safeText(proposed.body, 1000)) return;
      if (rateClaim(proposed.body, facts)) section = {...proposed, kind: 'calculation'};
      else if (!attributed(proposed.body, facts, [proposed.heading])) return;
    }
    let proof;
    if (section.kind === 'calculation') {
      if (!safeText(section.body, 500)) return;
      proof = calculate(proposed, selected, facts);
      if (!proof || !safeText(proof.text, 1000)) return;
      results.push(proof);
    }
    parts.push({section, facts, proof});
  }
  return {title: data.title, summary: data.summary, parts, results};
}

function validateSections(draft: NonNullable<ReturnType<typeof prepareDocument>>, evidence: DocumentEvidence[]) {
  const data = {title: directClaims(draft.title, draft.results), summary: directClaims(draft.summary, draft.results)};
  const references = new Set(draft.parts.flatMap(p => p.section.sources));
  const all = factsFor(evidence.filter(e => references.has(e.id)));
  if (attributed(data.title, all) && attributed(data.summary, all)) {
    const sections: DocumentSection[] = [];
    const assets = new Set<string>();
    for (const {section, facts, proof} of draft.parts) {
      if (section.kind === 'list' || section.kind === 'flow') {
        if (
          !strings(section.items, 8, 250) ||
          !section.items.every((item: string) => attributed(item, facts, [section.heading]))
        )
          return;
      }
      const base = {heading: section.heading, sources: [...new Set<string>(section.sources)]};
      const supported = supportedBy(base.sources, evidence);
      if (!supported(base.heading)) return;
      switch (section.kind) {
        case 'text':
          if (!safeText(section.body, 1000) || !supported(section.body)) return;
          sections.push({...base, kind: 'text', body: section.body});
          break;
        case 'list':
        case 'flow':
          if (
            !strings(section.items, 8, 250) ||
            (section.kind === 'flow' && section.items.length < 2) ||
            !section.items.every((item: string) => supported(item))
          )
            return;
          sections.push({...base, kind: section.kind, items: section.items});
          break;
        case 'table':
          if (
            !strings(section.columns, 5, 60) ||
            section.columns.length < 2 ||
            !section.columns.every((column: string) => supported(column)) ||
            !Array.isArray(section.rows) ||
            !section.rows.length ||
            section.rows.length > 10 ||
            !section.rows.every(
              (row: unknown) =>
                strings(row, 5, 200) &&
                row.length === section.columns.length &&
                row.every(cell => supported(cell, true))
            )
          )
            return;
          if (!section.columns.every((column: string) => attributed(column, facts))) return;
          for (const row of section.rows) {
            if (
              !row.every((cell: string, i: number) =>
                attributed(cell, facts, [row[0], section.columns[i]], i ? row[0] : undefined)
              )
            )
              return;
          }
          sections.push({...base, kind: 'table', columns: section.columns, rows: section.rows});
          break;
        case 'chart': {
          if (
            !safeText(section.unit, 32) ||
            !Array.isArray(section.items) ||
            section.items.length < 2 ||
            section.items.length > 6
          )
            return;
          const items: {name: string; value: number; source: string}[] = [];
          for (const item of section.items) {
            const origin = evidence.find(e => e.id === item.source && base.sources.includes(e.id));
            // The original textual representation, label and common unit must
            // occur together in a literal excerpt sent to the model. Do not
            // convert units, calculate values or turn qualitative ratings into
            // numbers; semantic comparability still requires source review.
            if (
              !safeText(item.name, 60) ||
              typeof item.value !== 'string' ||
              !/^\d{1,12}(?:\.\d{1,6})?$/.test(item.value) ||
              !safeText(item.quote, 200) ||
              !origin?.excerpt?.includes(item.quote) ||
              !attributed(item.quote, factsFor([origin]), [item.name], item.name) ||
              !item.quote.includes(item.name) ||
              !chartUnit(item.quote, item.value, section.unit, origin.excerpt) ||
              JSON.stringify(
                item.quote
                  .replace(item.name, '')
                  .replace(section.unit, '')
                  .match(/-?\d[\d,]*(?:\.\d+)?/g)
              ) !== JSON.stringify([item.value]) ||
              items.some(i => i.name === item.name)
            )
              return;
            items.push({name: item.name, value: Number(item.value), source: origin.id});
          }
          if (!items.some(i => i.value > 0)) return;
          sections.push({...base, kind: 'chart', unit: section.unit, items});
          break;
        }
        case 'calculation': {
          if (!proof) return;
          sections.push({...base, kind: 'text', body: proof.text});
          break;
        }
        case 'asset': {
          const asset = evidence.find(e => e.id === section.asset && e.asset);
          if (!asset || !base.sources.includes(asset.id) || assets.has(asset.id)) return;
          assets.add(asset.id);
          sections.push({...base, kind: 'asset', asset: asset.asset!});
          break;
        }
        default:
          return;
      }
    }
    const cited = supportedBy(
      sections.flatMap(section => section.sources),
      evidence
    );
    if (!cited(data.title) || !cited(data.summary)) return;
    return {title: data.title, summary: data.summary, sections};
  }
  return;
}
