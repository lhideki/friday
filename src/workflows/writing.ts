import {renderResult, sourceTable} from '../tools/computation/result.ts';
import {comparisonFor, csvFor, summarizeTables} from '../tools/computation/tabular.ts';
import type {
  Answer,
  Attachment,
  Files,
  Findings,
  Plan,
  Section,
  SummaryTable,
  Task,
  WritingSpec
} from '../contracts/index.ts';
import {clean} from '../planning/attachments.ts';
import {missionParts} from '../planning/mission.ts';
import {documentProse} from '../shared/document-prose.ts';
import {escapeMarkdown} from '../shared/markup.ts';
import {layoutSections} from '../tools/verification/experience.ts';

const encode = (value: unknown) => JSON.stringify(value, null, 2);
const short = (text: string) => clean(text).replace(/\s+/g, ' ').trim().slice(0, 240);
const part = (heading: string, body: string): Section => ({heading, body});

// Calculations and conversions use the actual input rows. When authorship
// requires a model, only the assignment trace is available offline.
function outline(mission: string): WritingSpec {
  const title = short(missionParts(mission).instruction).slice(0, 48);
  return {title, summary: title, points: []};
}

function tableSummary({rows, count}: SummaryTable) {
  const [, column, , sum] = rows[0];
  if (sum === '—') return '表には合計 ' + count + ' 件の記録があります。';
  const group = rows.filter(([label, key, , total]) => label.includes('=') && key === column && total !== '—');
  const highest = group.toSorted((a, b) => Number(b[3]) - Number(a[3]))[0];
  const format = (n: string) => Number(n).toLocaleString('ja-JP', {maximumFractionDigits: 6});
  return (
    '「' +
    column +
    '」の合計は ' +
    format(sum) +
    ' です。' +
    (group.length > 1 && group.filter(row => row[3] === highest[3]).length === 1
      ? '区分別では「' + highest[0] + '」が ' + format(highest[3]) + ' で最も多くなっています。'
      : '')
  );
}

function localSections(spec: WritingSpec, mission: string) {
  const {statistics} = spec;
  if (spec.conversion)
    return [part('データの扱い', '列名と行の順序を保ち、先頭のゼロを残すため値を文字列として扱います。')];
  if (spec.previewOnly)
    return (spec.assignments ?? []).map(({id, name, instance, deps}) =>
      part(
        id + ' ' + name,
        '担当は ' + instance + ' です。' + (deps.length ? deps.join('、') + ' の完了を待ちます。' : '')
      )
    );
  if (statistics) {
    const [label, column, n, sum, mean, min, max] = statistics.rows[0];
    return [
      part('データの範囲', statistics.tables + ' 件の表から ' + statistics.count + ' 行を集計しました。'),
      part(
        '主な結果',
        label +
          'の「' +
          column +
          '」は ' +
          n +
          ' 件です。' +
          (sum === '—'
            ? '数値列がないため、件数を示しています。'
            : '平均は ' + mean + '、最小値は ' + min + '、最大値は ' + max + ' です。')
      )
    ];
  }
  return [part('ご依頼', short(missionParts(mission).instruction))];
}

export function prepareWriting(
  task: Task,
  plan: Plan,
  files: Files,
  attachments: Attachment[],
  spec: WritingSpec,
  decision: WritingSpec | undefined,
  defect: boolean
): Files {
  const {mission} = plan.config;
  const {delivery} = plan;
  const analysis = task.workflow === 'analysis';
  switch (task.id) {
    case 'T1': {
      const outlineData = decision ?? outline([mission, ...(task.instructions ?? [])].join('\n'));
      if (!decision && delivery.notice) Object.assign(outlineData, {title: delivery.name, summary: delivery.goal});
      if (!analysis && !outlineData.criteria?.length) outlineData.criteria = [delivery.goal];
      if (delivery.previewOnly)
        Object.assign(outlineData, {
          previewOnly: true,
          title: delivery.name + 'の模擬実行',
          summary: '担当と作業の順序を記録しました。ご依頼の本文は生成していません。',
          points: [],
          assignments: plan.tasks
            .filter(t => !t.join)
            .map(({id, name, instance, agent, deps}) => ({id, name, instance: instance ?? agent, deps}))
        });
      if (delivery.convert) {
        const data = sourceTable(attachments, mission);
        Object.assign(outlineData, {
          title: '表の形式変換',
          conversion: delivery.file,
          summary: data.rows.length + ' 行、' + data.columns.length + ' 列を ' + delivery.file + ' に変換しました。',
          points: []
        });
      }
      if (analysis) {
        const statistics = summarizeTables(attachments, mission);
        outlineData.statistics = {...statistics, rows: statistics.rows.slice(0, 8)};
        if (!decision)
          Object.assign(outlineData, {
            title: '集計結果',
            summary:
              statistics.tables === 1
                ? tableSummary(statistics)
                : statistics.tables + ' 件の表を個別に集計しました。全体で ' + statistics.count + ' 行あります。'
          });
        // Only the preview for downstream calls is bounded. The final
        // table is independently recomputed from all rows in T3 and T5.
        while (outlineData.statistics.rows.length > 1 && Buffer.byteLength(JSON.stringify(outlineData)) > 10800)
          outlineData.statistics.rows.pop();
      }
      return {'spec.json': encode(outlineData)};
    }
    case 'T2': {
      const sections = decision?.sections ?? localSections(spec, mission);
      return {'draft.json': encode({sections})};
    }
    case 'T3': {
      const table = analysis ? summarizeTables(attachments, mission) : undefined;
      const points =
        decision?.points ??
        (delivery.previewOnly
          ? (spec.assignments ?? []).map(t => t.id + ' ' + t.name + ' · ' + t.instance)
          : [
              analysis
                ? '数値列の空欄を除いて計算しています。数値以外を含む列は集計値の対象外です。'
                : '変換結果を元の行と列に照らして確認します。'
            ]);
      return {'findings.json': encode({points, table}), ...(table ? {'summary.csv': csvFor(table)} : {})};
    }
    case 'T4': {
      if (task.adjustments) {
        const answer: Answer = JSON.parse(files['answer.json']);
        const presets = Object.fromEntries(
          task.adjustments.map(key => [
            key,
            key === 'reading' ? (decision?.reading ?? 'line') : (decision?.headings ?? 'number')
          ])
        );
        answer.sections = layoutSections(answer.sections, presets, answer.finalAnswer);
        answer.markdownVersion = 2;
        return {'answer.json': encode(answer), 'answer.md': answerMarkdown(answer)};
      }
      const {table, points}: Findings = JSON.parse(files['findings.json']);
      const {sections} = JSON.parse(files['draft.json']);
      const answer: WritingSpec = decision ?? {
        title: spec.title,
        summary: spec.summary,
        sections:
          delivery.convert || delivery.previewOnly || delivery.notice
            ? sections
            : [...sections, part('確認事項', points.join('\n'))]
      };
      if (!answer.title || !answer.summary || !answer.sections) throw Error('文書の構成が不足しています。');
      const {lead, ...article} = answer;
      const result: Answer = {
        ...article,
        ...(lead === 'answer' ? {finalAnswer: answer.sections[0].body} : {}),
        markdownVersion: 2,
        title: answer.title,
        summary: answer.summary,
        sections: answer.sections,
        table,
        comparison: comparisonFor(table),
        simulated: !plan.catalog.live
      };
      if (delivery.notice) result.notice = delivery.notice;
      // The fault fixture corrupts only the disposable draft output. The
      // verifier has its own fixed expectations and is never model editable.
      if (defect) result.sections = [];
      const {body, preview} = renderResult(delivery, result, attachments, mission);
      if (preview) result.preview = preview;
      if (delivery.convert) result.convert = true;
      if (preview && !delivery.convert) result.tableBody = true;
      if (delivery.file) result.file = delivery.file;
      if (delivery.previewOnly) result.previewOnly = true;
      return {
        'answer.json': encode(result),
        'answer.md': answerMarkdown(result),
        ...(delivery.file ? {[delivery.file]: body ?? ''} : {})
      };
    }
    default:
      throw Error('文書の作業が未登録です。');
  }
}

export function answerMarkdown(answer: Answer) {
  const esc = escapeMarkdown;
  const lines = ['# ' + esc(answer.title), ''];
  if (answer.simulated && !answer.previewOnly && !answer.convert)
    lines.push('> モックで作成した下書きです。外部の事実確認は行っていません。', '');
  if (answer.notice) lines.push('> ' + esc(answer.notice), '');
  lines.push(esc(answer.summary), '');
  if (answer.file) lines.push('保存ファイル　`' + answer.file + '`', '');
  for (const section of answer.sections) {
    if (answer.tableBody) continue;
    const literal = (value: string) => value.split('\n').map(esc).join('  \n');
    const blocks = answer.markdownVersion === 2 && !answer.file && !answer.convert ? documentProse(section.body) : [];
    lines.push('## ' + esc(section.heading), '');
    if (!blocks.some(block => block.kind === 'table')) lines.push(literal(section.body));
    else {
      const row = (values: string[]) => '| ' + values.map(esc).join(' | ') + ' |';
      for (const block of blocks) {
        if (block.kind === 'text') lines.push(literal(block.value));
        else lines.push(row(block.columns), row(block.columns.map(() => '---')), ...block.rows.map(row));
        lines.push('');
      }
    }
    lines.push('');
  }
  if (answer.preview) {
    const {columns, rows, count} = answer.preview;
    const row = (values: string[]) => '| ' + values.map(v => esc(v.replace(/\r?\n/g, ' '))).join(' | ') + ' |';
    lines.push(
      '## データの先頭 ' + rows.length + ' 行(全 ' + count + ' 行)',
      '',
      row(columns),
      row(columns.map(() => '---')),
      ...rows.map(row),
      ''
    );
  }
  if (answer.table) {
    const {columns, rows} = answer.table;
    const line = (values: string[]) => '| ' + values.map(esc).join(' | ') + ' |';
    lines.push(
      '## ' + esc(answer.table.title ?? '集計表'),
      '',
      line(columns),
      line(columns.map(() => '---')),
      ...rows.map(line),
      '',
      answer.table.note ??
        '空欄は数値の件数・集計から除外しています。数値以外の値が混在する列は集計しません。最大で小数第6位まで表示します。',
      ''
    );
  }
  return lines.join('\n');
}
