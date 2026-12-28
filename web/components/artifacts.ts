import type {Answer, Brief, Research} from '../../src/contracts/index.ts';
import {answerLayout, type AnswerPart} from '../../src/shared/report-layout.ts';
import {link, make} from '../dom.ts';
import {proseView} from './document-prose.ts';
import {fileUrl} from '../fleet/observatory.ts';
import type {Artifact} from '../fleet/types.ts';

const texts = new Map<string, Promise<string>>();
export function downloadLink(base: string, filename: string) {
  const anchor = link(filename + ' を保存', base + encodeURIComponent(filename));
  anchor.download = filename;
  return anchor;
}
export function forgetRuns(ids: string[]) {
  for (const url of texts.keys()) if (ids.includes(url.split('/')[2])) texts.delete(url);
}
function sourceText(url: string) {
  if (!texts.has(url)) {
    if (texts.size >= 60) texts.delete(texts.keys().next().value!);
    texts.set(
      url,
      fetch(url)
        .then(response => {
          if (!response.ok) throw Error();
          return response.text();
        })
        .catch(() => {
          texts.delete(url);
          return '成果物を取得できませんでした。';
        })
    );
  }
  return texts.get(url)!;
}

export function researchReport(file: Artifact) {
  const section = make('section', '調査結果を読み込み中…', 'research-report');
  sourceText(fileUrl(file))
    .then(raw => {
      const {perspective, text, citations, mock}: Research = JSON.parse(raw);
      section.replaceChildren(make('h3', file.source.task + ' · ' + perspective + (mock ? '(モック)' : '')));
      const body = make('p');
      let cursor = 0;
      // Citation offsets may cover the actual supporting prose, not a
      // disposable marker. Insert links at the end of each range (including
      // overlaps), keeping every character of the recorded research output.
      const ordered = (Array.isArray(citations) ? citations : [])
        .flatMap((c, index) => {
          if (
            !c ||
            !Number.isInteger(c.start) ||
            !Number.isInteger(c.end) ||
            c.start < 0 ||
            c.start >= c.end ||
            c.end > text.length
          )
            return [];
          let url: URL;
          try {
            url = new URL(c.url);
          } catch {
            return [];
          }
          if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return [];
          return [{c, index, url}];
        })
        .sort((a, b) => a.c.end - b.c.end);
      for (const {c, index: i, url} of ordered) {
        body.append(text.slice(cursor, c.end));
        const marker = /^\[\d+\]$/.test(text.slice(c.start, c.end).trim());
        const label = '[' + (i + 1) + '] ' + url.hostname + ' ↗';
        const source = link(marker ? url.hostname + ' ↗' : label, url.href);
        source.setAttribute('aria-label', '出典 ' + label);
        source.title = c.title;
        body.append(source);
        cursor = c.end;
      }
      body.append(text.slice(cursor));
      section.append(body, link('調査 JSON ↗', fileUrl(file)));
    })
    .catch(() => {
      section.textContent = '調査結果の形式を確認してください。';
    });
  return section;
}

export function answerView(
  base: string,
  {kind, file, downloads = []}: Pick<Brief, 'kind' | 'file' | 'downloads'>,
  selection: {only?: AnswerPart; omit?: AnswerPart[]} = {}
) {
  const article = make('article', '', 'written-answer');
  const actions = make('div', '', 'answer-links');
  const links = [['answer.md', '回答を保存(Markdown)↓']];
  for (const item of downloads)
    if (/^[a-z-]+\.(csv|json)$/.test(item.file)) links.push([item.file, item.label + '(' + item.file + ')↓']);
  if (kind === 'analysis') links.push(['summary.csv', '集計表を保存(CSV)↓']);
  if (file && ['result.txt', 'result.csv', 'result.json'].includes(file)) links.unshift([file, file + ' を保存 ↓']);
  for (const [name, label] of links) {
    const a = make('a', label);
    a.href = base + name;
    a.download = name;
    actions.append(a);
  }
  const body = make('div', '回答を読み込んでいます…');
  if (!selection.only) article.append(actions);
  article.append(body);
  sourceText(base + 'answer.json')
    .then(raw => {
      const answer: Answer = JSON.parse(raw);
      body.replaceChildren();
      if (!selection.only) body.append(make('h3', answer.title), make('p', answer.summary, 'answer-summary'));
      if (!selection.only && answer.notice) body.append(make('p', answer.notice, 'warn'));
      if (!selection.only && answer.simulated && !answer.previewOnly && !answer.convert)
        body.append(make('small', 'モックで作成した下書きです。外部の事実確認は行っていません。', 'dim'));
      for (const part of answerLayout(answer)) {
        if ((selection.only && part !== selection.only) || selection.omit?.includes(part)) continue;
        if (part === 'prose') {
          const prose = make('section', '', 'answer-prose');
          for (const {heading, body: text} of answer.sections)
            prose.append(make('h4', heading), ...(answer.file || answer.convert ? [make('p', text)] : proseView(text)));
          body.append(prose);
          continue;
        }
        if (part === 'comparison') {
          const {title, items, scale} = answer.comparison!;
          const chart = make('figure', '', 'comparison');
          chart.append(make('figcaption', title));
          for (const {name, value} of items) {
            const line = make('div');
            const meter = make('meter');
            meter.max = scale ?? Math.max(...items.map(item => item.value), Number.EPSILON);
            meter.value = value;
            meter.setAttribute('aria-label', name);
            line.append(
              make('span', name),
              meter,
              make('b', value.toLocaleString('ja-JP', {maximumFractionDigits: 6}))
            );
            chart.append(line);
          }
          body.append(chart);
          continue;
        }
        const content = part === 'table' ? answer.table! : answer.preview!;
        const heading =
          part === 'table'
            ? (answer.table?.title ?? '集計結果の表')
            : 'データの先頭 ' + content.rows.length + ' 行(全 ' + answer.preview!.count + ' 行)';
        body.append(make('h4', heading));
        const wrap = make('div', '', 'answer-table');
        wrap.tabIndex = 0;
        wrap.setAttribute('aria-label', heading);
        const table = make('table'),
          head = table.createTHead().insertRow();
        for (const column of content.columns) {
          const cell = make('th', column);
          cell.scope = 'col';
          head.append(cell);
        }
        const rows = table.createTBody();
        for (const values of content.rows) {
          const row = rows.insertRow();
          for (const value of values) row.insertCell().textContent = value;
        }
        wrap.append(table);
        body.append(wrap);
        if (part === 'table' && answer.table?.note) body.append(make('small', answer.table.note, 'dim'));
      }
    })
    .catch(() => {
      body.textContent = '回答を取得できませんでした。';
    });
  return article;
}

// Keep HTML, JavaScript and model output inert. Images are PNGs taken in the
// isolated Chromium test. Never mount an application in the inspector.
export function artifact(file: Artifact & {action: string}, compact = false) {
  const url = fileUrl(file),
    image = ['preview.png', 'mobile.png'].includes(file.name);
  const figure = make('figure', '', 'full-artifact');
  const caption = make('figcaption');
  caption.append(
    make('b', file.action + ' / ' + (image ? 'IMAGE' : 'TEXT')),
    compact ? make('span', file.name) : link(file.name + ' ↗', url)
  );
  figure.append(caption);
  if (file.name.startsWith('research-')) {
    if (compact) figure.append(make('p', '出典と本文は詳細で確認', 'dim'));
    else figure.append(researchReport(file));
    return figure;
  }
  if (image) {
    const img = make('img');
    img.alt = 'ブラウザーで検査した成果物の表示';
    img.width = file.name === 'mobile.png' ? 390 : 1024;
    img.height = file.name === 'mobile.png' ? 780 : 620;
    img.src = url;
    figure.append(img);
  } else {
    const pre = make('pre', '読込中…');
    sourceText(url).then(text => {
      pre.textContent = compact ? text.slice(0, 620) : text;
    });
    if (!compact) pre.tabIndex = 0;
    figure.append(pre);
  }
  return figure;
}
