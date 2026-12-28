import type {Answer, Artifacts, Research, Run} from '../contracts/index.ts';
import type {AuthoredDocument, DocumentSection} from '../contracts/reports.ts';
import {line} from '../models/language.ts';
import {answerLayout} from '../shared/report-layout.ts';
import {attributed, calculate, factsFor, rateClaim} from './measurement-evidence.ts';

export interface DocumentEvidence {
  id: string;
  label: string;
  excerpt?: string;
  asset?: 'screen' | 'comparison' | 'table' | 'preview';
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
      evidence.push({
        id: 'answer',
        label: '成果物本文',
        excerpt: line(
          [answer.title, answer.summary, ...answer.sections.map(section => section.heading + '：' + section.body)].join(
            '\n'
          ),
          1600
        )
      });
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
    evidence.push({
      id: file.replace('.json', ''),
      label: line(research.perspective, 100),
      // The original source and its citations stay in the report appendix.
      excerpt: line(research.text, Math.floor(3600 / Math.max(1, s.plan.searches ?? 1)))
    });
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

// The model proposes content and ordering, but never paths, CSS, HTML, URLs,
// chart values or executable markup. A reference must resolve to evidence
// actually made available to that invocation. Invalid designs fall back.
export function parseDocument(value: unknown, evidence: DocumentEvidence[]): AuthoredDocument | undefined {
  if (typeof value !== 'string' || value.length > 10000 || !evidence.length) return;
  try {
    const data = JSON.parse(value);
    if (
      !safeText(data.title, 120) ||
      !safeText(data.summary, 600) ||
      !Array.isArray(data.sections) ||
      !data.sections.length ||
      data.sections.length > 8
    )
      return;
    const references = new Set(data.sections.flatMap((s: DocumentSection) => s.sources));
    const all = factsFor(evidence.filter(e => references.has(e.id)));
    if (!attributed(data.title, all) || !attributed(data.summary, all)) return;
    const sections: DocumentSection[] = [];
    const assets = new Set<string>();
    for (const proposed of data.sections) {
      let section = proposed;
      if (
        !safeText(section.heading, 100) ||
        !strings(section.sources, 6, 32) ||
        !section.sources.every((id: string) => evidence.some(e => e.id === id))
      )
        return;
      const selected = evidence.filter(e => section.sources.includes(e.id));
      const facts = factsFor(selected);
      if (!attributed(section.heading, facts)) return;
      if (section.kind === 'text') {
        if (!safeText(section.body, 1000)) return;
        if (rateClaim(section.body, facts)) section = {...proposed, kind: 'calculation'};
        else if (!attributed(section.body, facts, [section.heading])) return;
      }
      if (section.kind === 'list' || section.kind === 'flow') {
        if (!strings(section.items, 8, 250) || !section.items.every((item: string) => attributed(item, facts))) return;
      }
      const base = {heading: section.heading, sources: [...new Set<string>(section.sources)]};
      switch (section.kind) {
        case 'text':
          if (!safeText(section.body, 1000)) return;
          sections.push({...base, kind: 'text', body: section.body});
          break;
        case 'list':
        case 'flow':
          if (!strings(section.items, 8, 250) || (section.kind === 'flow' && section.items.length < 2)) return;
          sections.push({...base, kind: section.kind, items: section.items});
          break;
        case 'table':
          if (
            !strings(section.columns, 5, 60) ||
            section.columns.length < 2 ||
            !Array.isArray(section.rows) ||
            !section.rows.length ||
            section.rows.length > 10 ||
            !section.rows.every((row: unknown) => strings(row, 5, 200) && row.length === section.columns.length)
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
              !item.quote.includes(section.unit) ||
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
          if (!safeText(section.body, 500)) return;
          const body = calculate(proposed, selected, facts);
          if (!safeText(body, 1000)) return;
          sections.push({...base, kind: 'text', body});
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
    return {title: data.title, summary: data.summary, sections};
  } catch {
    return;
  }
}
