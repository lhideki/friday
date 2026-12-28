import {readFileSync} from 'node:fs';
import type {Artifacts, Report, ReportActivity} from '../contracts/index.ts';
import {launchBrowser} from '../platform/chromium.ts';
import {escapeMarkup as esc} from '../shared/markup.ts';
import {reportDocument, type ReportBlock} from './report-export.ts';

const logo = readFileSync(new URL('../../web/branding/friday-logo.svg', import.meta.url), 'base64');

// Keep the first column and row order as a reference when a wide result
// needs more than one table to fit the printable width.
function printTable(columns: string[], rows: string[][]) {
  const blocks = [];
  for (let start = 1; start < Math.max(2, columns.length); start += 6) {
    const slice = (row: string[]) => [row[0], ...row.slice(start, start + 6)];
    const caption =
      columns.length > 7
        ? '<caption>先頭列と ' +
          (start + 1) +
          '〜' +
          Math.min(columns.length, start + 6) +
          ' 列目(全 ' +
          columns.length +
          ' 列)</caption>'
        : '';
    blocks.push(
      '<table>' +
        caption +
        '<thead><tr>' +
        slice(columns)
          .map(c => '<th>' + esc(c) + '</th>')
          .join('') +
        '</tr></thead><tbody>' +
        rows
          .map(
            row =>
              '<tr>' +
              slice(row)
                .map(c => '<td>' + esc(c) + '</td>')
                .join('') +
              '</tr>'
          )
          .join('') +
        '</tbody></table>'
    );
  }
  return blocks.join('');
}

function renderBlock(item: ReportBlock) {
  switch (item.kind) {
    case 'table':
      return printTable(item.columns, item.rows);
    case 'figure':
      return (
        '<figure class="' +
        item.style +
        '"><img alt="' +
        esc(item.caption) +
        '" src="' +
        item.src +
        '">' +
        '<figcaption>' +
        esc(item.caption) +
        '</figcaption></figure>'
      );
    case 'flow':
      return '<ol class="report-flow">' + item.items.map(value => '<li>' + esc(value) + '</li>').join('') + '</ol>';
    case 'list':
      return '<ol>' + item.items.map(value => '<li>' + esc(value) + '</li>').join('') + '</ol>';
    case 'citation':
      return (
        '<p class="source"><a href="' + esc(item.url) + '">' + esc(item.title) + '</a><br>' + esc(item.url) + '</p>'
      );
    default:
      return '<p class="' + item.style + '">' + esc(item.value) + '</p>';
  }
}

function printPage(doc: ReturnType<typeof reportDocument>) {
  const sections = doc.sections
    .map(
      ({id, heading, blocks}) =>
        (id === 'manager' ? '<div class="interviews">' : '') +
        '<section class="' +
        id +
        '"><h2>' +
        esc(heading) +
        '</h2>' +
        blocks.map(renderBlock).join('') +
        '</section>' +
        (id === 'observer' ? '</div>' : '')
    )
    .join('');
  const styles = readFileSync(new URL('./report-print.css', import.meta.url), 'utf8');
  return (
    '<!doctype html><html lang="ja"><meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'">' +
    '<title>Friday | ' +
    esc(doc.title) +
    ' | ' +
    esc(doc.subtitle) +
    '</title><style>' +
    styles +
    '</style><body>' +
    '<header><img alt="Friday" src="data:image/svg+xml;base64,' +
    logo +
    '"><div><b>' +
    esc(doc.subtitle) +
    '</b><br>' +
    esc(doc.strategy) +
    '　/　' +
    esc(doc.stamp) +
    '</div></header>' +
    '<main class="layout-' +
    doc.layout +
    '"><div class="eyebrow">' +
    (doc.local ? 'ローカル計算 ・ 実測値' : doc.live ? '実モデルでの実行' : 'モックでの実行 ・ 費用は合成値です') +
    '</div><h1>' +
    esc(doc.title) +
    '</h1><p class="goal">' +
    esc(doc.goal) +
    '</p>' +
    '<div class="answer"><strong>' +
    esc(doc.summary) +
    '</strong><p>' +
    esc(doc.next) +
    '</p></div>' +
    '<div class="totals"><span>使用済み <b>' +
    doc.cost +
    '</b></span><span>予算上限 <b>' +
    doc.budget +
    '</b></span><span>残額 <b>' +
    doc.balance +
    '</b></span></div>' +
    sections +
    '</main></body></html>'
  );
}

// Print the trusted template in a fresh, offline browser. The generated app,
// attached files and remote citations are never executed or fetched.
export async function reportPdf(report: Report, files: Artifacts = {}, activity?: ReportActivity) {
  const doc = reportDocument(report, files, activity);
  const browser = await launchBrowser();
  try {
    const context = await browser.newContext({
      offline: true,
      javaScriptEnabled: false,
      serviceWorkers: 'block',
      locale: 'ja-JP'
    });
    await context.route('**/*', route => route.abort());
    const page = await context.newPage();
    await page.setContent(printPage(doc), {waitUntil: 'load', timeout: 10000});
    if (!(await page.evaluate(() => [...document.images].every(img => img.complete && img.naturalWidth > 0))))
      throw Error('レポートの画像を読み込めませんでした。');
    return await page.pdf({
      format: 'A4',
      printBackground: true,
      tagged: true,
      outline: true,
      margin: {top: '14mm', bottom: '18mm', left: '17mm', right: '17mm'},
      displayHeaderFooter: true,
      headerTemplate: '<span></span>',
      footerTemplate:
        '<div style="margin:0 17mm;width:100%;font:9px Arial,sans-serif;color:#456176;display:flex;justify-content:space-between;border-top:1px solid #cad8df;padding:8px 0">' +
        '<div>FRIDAY　 /　 ' +
        esc(doc.id) +
        '　 /　 ' +
        esc(doc.stamp.split(' ')[0]) +
        '</div>' +
        '<div><span class="pageNumber"></span>　/　<span class="totalPages"></span></div></div>'
    });
  } finally {
    await browser.close();
  }
}
