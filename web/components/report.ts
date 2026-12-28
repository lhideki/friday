import type {Brief, ManagerReport, ObserverReport, Report} from '../../src/contracts/index.ts';
import {roleLabel} from '../../src/shared/roles.ts';
import {reportLayout, type ReportPart} from '../../src/shared/report-layout.ts';
import {$, link, make} from '../dom.ts';
import {apiLabel, usd} from '../fleet/observatory.ts';
import type {Seek} from '../fleet/types.ts';
import {answerView, downloadLink, researchReport} from './artifacts.ts';
import {reportCharts} from './visuals.ts';

const eventNo = (n: number) => 'E' + String(n).padStart(3, '0');

function evidence(n: number | undefined, seek: Seek) {
  if (!n) return make('span', '判定前', 'dim');
  const button = make('button', eventNo(n) + ' ↗', 'small');
  button.title = '根拠となるイベントに移動します。';
  button.dataset.seq = String(n);
  button.onclick = () => {
    $('reportDialog').close();
    seek(n);
  };
  return button;
}

function response(answer: ManagerReport | ObserverReport, seek: Seek) {
  const section = make('section', '', 'report-answer');
  section.dataset.role = answer.role;
  const header = make('div', '', 'report-header');
  header.append(make('h3', roleLabel(answer.role)), evidence(answer.source, seek));
  section.append(header, make('p', answer.question, 'question'), make('p', answer.answer));
  return section;
}

function screen(url: string, label: string, caption: string) {
  const figure = make('figure'),
    img = make('img');
  const zoom = link('', url);
  zoom.title = '画像を別タブで拡大します。';
  img.alt = caption;
  img.onerror = () => (figure.closest('.report-compare') ?? figure).remove();
  img.src = url;
  zoom.append(img);
  figure.append(zoom, make('figcaption', label + '　拡大 ↗', 'dim'));
  return figure;
}

function comparison(report: Report) {
  const {brief, id, rev, iteration} = report;
  const section = make('section', '', 'report-compare');
  if (!brief?.comparison) return section;
  const panel = make('div');
  const image = (n: number, label: string) =>
    screen(
      '/apps/' + id + '/' + rev + '/' + n + '/mobile.png',
      label + ' · 反復 ' + n,
      label + 'のスマホ画面、反復 ' + n
    );
  panel.append(image(brief.comparison.iteration, '改善前'), image(iteration, '改善後'));
  section.append(
    make('h3', 'スマホ画面の改善前と改善後'),
    make('p', brief.comparison.description + 'どちらも画面幅390pxでの検査結果です。'),
    panel
  );
  return section;
}

export function retainedView(report: Report, showPreview = false) {
  const {retained} = report;
  if (!retained) throw Error('合格版がありません。');
  const base = '/apps/' + report.id + '/' + report.rev + '/' + retained.iteration + '/';
  const section = make('section', '', 'retained-output');
  section.append(make('h3', '直前の合格版 · ' + eventNo(retained.source)), make('p', retained.text));
  if (retained.format === 'text') section.append(answerView(base, retained));
  else if (retained.file) section.append(downloadLink(base, retained.file), link('利用手順', base + 'README.md'));
  section.append(link('合格版の試験結果', base + 'tests.json'));
  if (showPreview && retained.preview) {
    const gallery = make('div', '', 'report-gallery');
    gallery.append(
      screen(
        base + 'preview.png',
        '直前の合格版 · 反復 ' + retained.iteration,
        '反復 ' + retained.iteration + ' の検査済み画面です。現在の反復の成果物ではありません。'
      )
    );
    section.append(gallery);
  }
  return section;
}

function overview(report: Report) {
  const {brief} = report;
  const section = make('section', '', 'report-overview');
  const base = '/apps/' + report.id + '/' + report.rev + '/' + report.iteration + '/';
  const ready = report.status === 'completed' && !report.doubts.length;
  const guide = make('div');
  if (brief) guide.append(make('h3', brief.scope), make('p', brief.goal));
  if (ready && !brief?.answer && brief?.file) {
    guide.append(downloadLink(base, brief.file), link('利用手順', base + 'README.md'));
  }
  if (brief?.steps.length) {
    const steps = make('ol');
    steps.append(...brief.steps.map(step => make('li', step)));
    guide.append(steps);
  }
  if (guide.childElementCount && !brief?.answer) section.append(guide);
  if (ready && brief?.answer) section.append(answerView(base, brief));
  if (report.retained) section.append(retainedView(report, true));
  if (ready && brief?.preview) {
    const gallery = make('div', '', 'report-gallery');
    gallery.append(screen(base + 'preview.png', 'PC', '検査したアプリの画面'));
    if (brief.mobile)
      gallery.append(
        screen(
          base + 'mobile.png',
          'スマホ',
          brief.kind === 'tasks' ? 'タスクを編集する画面' : '幅390px で確認した画面'
        )
      );
    section.append(gallery, make('p', '検査時の画面です。表示内容は試験用データです。', 'dim gallery-caption'));
  }
  return section;
}

function results(brief: Brief) {
  const section = make('section', '', 'report-results');
  const table = make('table'),
    header = table.createTHead().insertRow();
  for (const name of ['確認したこと', '合格 / 全件', '結果']) {
    const cell = make('th', name);
    cell.scope = 'col';
    header.append(cell);
  }
  const body = table.createTBody();
  for (const row of brief.rows) {
    const tr = body.insertRow();
    for (const value of row) tr.insertCell().textContent = value;
  }
  const wrap = make('div', '', 'report-table-wrap');
  wrap.tabIndex = 0;
  wrap.setAttribute('aria-label', '確認結果の表');
  wrap.append(table);
  section.append(
    wrap,
    ...brief.changes.map(line => make('p', line, 'report-change')),
    ...brief.notes.map(line => make('p', line, 'dim'))
  );
  return section;
}

export async function downloadPdf(event: Event) {
  event.preventDefault();
  const anchor = $('savePdf'),
    message = $('reportDownloadStatus');
  if (!anchor.hasAttribute('href') || anchor.ariaBusy === 'true') return;
  const url = anchor.href;
  anchor.ariaBusy = 'true';
  message.textContent = 'PDF を作成しています…';
  try {
    const response = await fetch(url);
    if (!response.ok) {
      const {error} = await response.json();
      message.textContent = error || 'PDF を保存できませんでした。';
      return;
    }
    const blob = await response.blob();
    const save = make('a');
    save.href = URL.createObjectURL(blob);
    save.download =
      response.headers.get('content-disposition')?.match(/filename="([\w.-]+)"/)?.[1] ?? 'friday-report.pdf';
    save.click();
    setTimeout(() => URL.revokeObjectURL(save.href), 30000);
    message.textContent = '';
  } catch {
    message.textContent = 'PDF を保存できませんでした。接続をご確認ください。';
  } finally {
    anchor.ariaBusy = 'false';
  }
}

export function renderReport(report: Report | undefined | null, seek: Seek) {
  const main = $('reportContent');
  $('reportSummary').hidden = !report;
  if (!report) {
    $('reportDialog').close();
    main.replaceChildren();
    delete main.dataset.key;
    delete main.dataset.layout;
    $('reportMessage').textContent = '';
    $('saveReport').removeAttribute('href');
    $('savePdf').removeAttribute('href');
    $('reportDownloadStatus').textContent = '';
    return;
  }
  const key = report.id + '-' + report.seq;
  if ($('reportDialog').open && !$('questionPanel').hidden && main.dataset.run === report.id) {
    $('reportMessage').textContent = report.summary;
    return;
  }
  if (main.dataset.key === key) return;
  main.dataset.run = report.id;
  main.dataset.key = key;
  const focused =
    document.activeElement instanceof HTMLElement && main.contains(document.activeElement)
      ? document.activeElement
      : null;
  const focusRole = focused?.closest<HTMLElement>('[data-role]')?.dataset.role;
  const focusSeq = focused?.dataset.seq;
  const {manager: m, observer: o} = report;
  const layout = reportLayout(report);
  main.dataset.layout = layout.kind;
  $('reportMessage').textContent = report.summary;
  $('reportTitle').textContent = report.title + ' · ' + eventNo(report.seq);
  main.replaceChildren(
    make(
      'p',
      report.strategy +
        ' · 仕様 v' +
        report.rev +
        ' · 反復 ' +
        report.iteration +
        ' · ' +
        (report.local
          ? 'ローカル計算 · 実測値です。'
          : report.live
            ? '実モデル · 費用は推計です。'
            : 'モック · 使用量と費用は合成値です。' + (m.searches ? 'Web 検索と出典確認も模擬しています。' : '')),
      'dim'
    ),
    make('strong', report.summary, 'report-lead'),
    make('p', report.next)
  );
  const opinions = make('section', '', 'report-opinions');
  for (const opinion of report.opinions ?? []) {
    opinions.append(
      make(
        'h3',
        roleLabel(opinion.role) +
          ' · 反復 ' +
          opinion.iteration +
          (opinion.model ? ' · ' + opinion.model : ' · 記録による報告')
      ),
      make('p', opinion.note, opinion.skipped ? 'dim' : '')
    );
  }
  const {section: figures, costs} = reportCharts(report, seek);
  const notes = make('section', '', 'report-warnings');
  if (report.doubts.length) {
    notes.append(make('h3', '未確認事項'));
    for (const doubt of report.doubts) notes.append(make('p', doubt, 'warn'));
  }
  const research = make('details', '', 'report-research');
  if (m.researchFiles?.length) {
    research.open = layout.kind === 'research';
    research.append(
      make('summary', (report.live ? '調査結果と出典' : '模擬調査結果') + ' · ' + m.researchFiles.length + ' 件')
    );
    for (const {task, name} of m.researchFiles) {
      research.append(
        researchReport({name, source: {run_id: report.id, rev: report.rev, iteration: report.iteration, task}})
      );
    }
  }
  const parts: Partial<Record<ReportPart, HTMLElement>> = {
    result: overview(report),
    ...(report.status === 'completed' && !report.doubts.length && report.brief?.comparison
      ? {comparison: comparison(report)}
      : {}),
    ...(report.brief ? {checks: results(report.brief)} : {}),
    quality: figures,
    research,
    notes,
    opinions
  };
  for (const part of layout.parts) {
    const block = parts[part];
    if (block?.childElementCount) main.append(block);
  }
  const stats = make('div', '', 'report-stats');
  for (const [name, value] of [
    ['作業', m.done + ' / ' + m.total],
    ['参加', m.participants + ' 個体'],
    ['費用', usd(o.spent)],
    ['残予算', usd(o.remaining)]
  ]) {
    const item = make('div', '', 'mini');
    item.append(make('small', name), make('b', value));
    stats.append(item);
  }
  const columns = make('div', '', 'report-columns');
  const manager = response(m, seek),
    observer = response(o, seek);
  if (m.delegated) manager.append(make('p', '実行基盤が Manager の回答を担当します。', 'dim'));
  if (m.progress) {
    const row = make('div', '進捗の根拠', 'report-header');
    row.append(evidence(m.progress, seek));
    manager.append(row);
  }
  manager.append(make('p', '残作業の推計　' + usd(m.remainingEstimate), 'sub'));
  if (m.repair)
    manager.append(make('p', '修正案　' + m.repair.tasks.join('、') + ' / 必要な予約額 ' + usd(m.repair.ceiling)));
  if (m.joinPolicy) manager.append(make('p', m.joinPolicy, 'sub'));
  if (m.joined?.length) manager.append(make('p', '途中参加　' + m.joined.join('、')));
  if (m.remaining.length) manager.append(make('p', '未完了　' + m.remaining.join('、')));
  if (m.outputs.length && report.status === 'completed') {
    manager.append(make('p', '成果物　' + m.outputs.join('、')));
    const base = '/apps/' + report.id + '/' + report.rev + '/' + report.iteration + '/';
    manager.append(link('試験結果', base + 'tests.json'));
  }
  observer.append(make('p', '予算上限 ' + usd(o.budget) + ' / 予約中 ' + usd(o.reserved), 'sub'));
  if (o.questionCost)
    observer.append(
      make('p', 'この時点の質問費と予約 ' + usd(o.questionCost) + ' を残額から差し引いています。', 'sub')
    );
  for (const [api, row] of Object.entries(o.byApi ?? {}))
    observer.append(make('p', apiLabel(api) + ' · ' + row.count + ' 回 · ' + usd(row.cost), 'api-spending'));
  if (o.user.total && !report.brief)
    observer.append(make('p', '利用者視点の評価は、隔離したブラウザを使った模擬操作です。', 'dim'));
  for (const failure of [...o.fixed.failures, ...o.user.failures]) observer.append(make('p', '✕ ' + failure, 'warn'));
  columns.append(manager, observer);
  if (costs.childElementCount) main.append(make('h3', '予算の使い方'), costs);
  if (o.experiment) {
    const row = make('div', '', 'report-action');
    row.append(evidence(o.experiment.source, seek), make('p', o.experiment.text));
    main.append(row);
  }
  main.append(stats, columns);
  if (report.repairs?.length) {
    main.append(make('h3', '修正の経緯'));
    for (const item of report.repairs) {
      const row = make('div', '', 'report-action');
      const sources = make('div', '', 'report-evidence');
      if (item.evidence) sources.append(evidence(item.evidence, seek));
      sources.append(evidence(item.source, seek));
      row.append(
        sources,
        make(
          'p',
          item.text ??
            '反復 ' +
              item.iteration +
              ' で ' +
              item.targets.join('、') +
              ' に差し戻しました。対象　' +
              item.issues.join('、')
        )
      );
      main.append(row);
    }
  }
  if (o.interventions.length) {
    main.append(make('h3', '予算への介入 · ' + o.interventions.length + ' 件'));
    for (const item of o.interventions) {
      const row = make('div', '', 'report-action');
      row.append(evidence(item.source, seek), make('p', item.text));
      main.append(row);
    }
  }
  $('saveReport').href = '/api/runs/' + report.id + '/report?at=' + report.seq;
  $('savePdf').href = $('saveReport').getAttribute('href') + '&format=pdf';
  if (focused) {
    const button =
      main.querySelector<HTMLButtonElement>('button[data-seq="' + focusSeq + '"]') ??
      main.querySelector<HTMLButtonElement>('[data-role="' + focusRole + '"] button');
    (button ?? $('closeReport')).focus({preventScroll: true});
  }
}
