import {requiredLanguages} from './mission.ts';
import {computationFor, computeStages, type ComputationRequest} from '../tools/computation/planning.ts';
import {isTable} from '../tools/computation/tabular.ts';
import type {Classification, Delivery, Proposal, Stages} from '../contracts/index.ts';
import {taxonomy} from '../fleet/taxonomy.ts';

// A workflow selects a fixed set of permissions, model response contracts
// and checks. Mission text and model output may supply data, never a handler.

const kinds = {
  analysis: ['text', 'データ集計', '入力された表を読み取り、件数と数値列の統計を Markdown と CSV にまとめます。'],
  document: ['text', '文書作成', 'ご依頼の目的に合わせて、要点と本文を Markdown にまとめます。'],
  general: ['text', 'ご依頼への回答', '目的、読み手、制約を踏まえ、依頼に直接答えます。'],
  research: ['research', '公開情報の調査', '調査結果と出典をまとめます。']
};

function outputFormat(request: string, purpose: string) {
  if (purpose === 'code') return 'txt';
  // A format can name an input or be the topic of a question. Require a
  // direction of conversion, an output verb or a separate format request.
  let file;
  for (const {index, 0: name} of request.matchAll(/\b(?:json|csv|txt)\b/gi)) {
    const before = request.slice(Math.max(0, index - 40), index).trimEnd();
    const after = request.slice(index + name.length, index + name.length + 48).trimStart();
    const deliver =
      /^(?:形式|ファイル)?\s*(?:(?:で|を)(?:出力|出し|返|提供|回答|保存|作成|生成|お願い|ください|納品|書き出|示し|提出|まとめ)|に(?:変換|して|整形|まとめ)|として(?:出力|保存|作成)|のみ|だけ)/;
    const specified =
      /(?:(?:出力|納品|回答|保存)(?:形式|先)?|形式)(?:は|を|[:：])$|(?:→|->)$|\b(?:as|return|output|generate|give me)(?: an?)?$/i.test(
        before
      ) ||
      (/\b(?:to|into)$/i.test(before) && (purpose === 'convert' || /\b(?:jsonl?|csv|tsv)\s+to$/i.test(before))) ||
      (/\bin(?: an?)?$/i.test(before) &&
        !/\b(?:what|which|is|are|contained|found|stored|included)\b.*\bin(?: an?)?$/i.test(before));
    const leadFormat = (!before || /[、。,:：]$/.test(before)) && /^(?:形式)?で(?!は|の|き|す|ある|読み込)/.test(after);
    if (
      deliver.test(after) ||
      specified ||
      leadFormat ||
      /^(?:形式|ファイル)で(?:[。.!]|$)/.test(after) ||
      (/^(?:形式|ファイル)?[。.!]?$/.test(after) && /[。、,]$/.test(before))
    )
      file = name.toLowerCase();
  }
  if (file) return file;
  if (
    /表形式(?!とは|の|について)|表に(?:して|まとめ)|(?:一覧表|比較表)(?!の|とは|について)|\b(?:as|in) a table\b/i.test(
      request
    )
  )
    return 'csv';
  if (['translate', 'rewrite'].includes(purpose) || /本文だけ|本文のみ|プレーンテキスト|\bplain text\b/i.test(request))
    return 'txt';
  return undefined;
}

// Only a single, unambiguous output count can be checked by section.
// Do not mistake a score, a source document count or a date for a quota.
function requestedCount(request: string, purpose: string) {
  if (!['ideas', 'plan', 'summary', 'explain', 'answer', 'compare', 'review'].includes(purpose)) return 0;
  const counts = [
    ...request.matchAll(
      /(?<!\d)(\d{1,2})\s*(?:案|つ|個|点(?!満点|以下|以上|未満)|項目|種類|件|\s+(?:ideas|options|points|examples)\b)/gi
    )
  ];
  if (counts.length !== 1) return 0;
  const [item] = counts;
  const after = request.slice(item.index + item[0].length).trim();
  if (/^の?(?:記事|原文|資料|ファイル|添付|データ|記録|事例を比較)/.test(after)) return 0;
  if (
    !['ideas', 'plan', 'summary', 'explain'].includes(purpose) &&
    !item[0].endsWith('案') &&
    !/^(?:に|を)?(?:挙げ|あげ|教え|提案|示し|考え|紹介|出し|列挙|作成)/.test(after)
  )
    return 0;
  return Number(item[1]);
}

// An intake request can be fulfilled in part without granting any new tool.
// Make that narrower deliverable explicit before quoting it.
function preparation(app: boolean) {
  return app
    ? {
        kind: 'document',
        format: 'text',
        purpose: 'design',
        name: 'アプリの設計案',
        goal: '利用場面、必要な機能、実装手順と動作の確認方法をまとめます。',
        notice: 'この環境では主要機能を実装できないため、設計案を作成します。アプリの生成や公開は行いません。'
      }
    : {
        kind: 'general',
        format: 'text',
        purpose: 'handoff',
        name: '実行前の準備',
        goal: '依頼に合わせて、そのまま使える下書きや手順、実行前に確認する事項をまとめます。',
        notice: '送信・公開・予約などの外部操作は行いません。手続きはご自身で行ってください。'
      };
}

export function deliveryFor(
  classification: Classification,
  input: ComputationRequest,
  live = false,
  proposal: Proposal = {}
): Delivery {
  const {category, webSearch, artifactRequested, documentRequested, purpose, request} = classification;
  if (
    proposal.designOnly ||
    (proposal.prepare && (classification.external || (classification.sync && artifactRequested)))
  )
    return {...preparation(proposal.designOnly || artifactRequested), ...(!live ? {previewOnly: true} : {})};
  const {attachments} = input;
  const computation = computationFor(input, proposal.metricGoal);
  if (computation) return computation;
  if (artifactRequested) {
    const languages = requiredLanguages(request);
    return {
      kind: 'artifact',
      format: 'file',
      name: 'ファイル制作',
      requiredLanguages: languages,
      ...(!live ? {simulation: true} : {}),
      interactive:
        !/(?:スクリプト|プログラム|コマンドライン|\b(?:script|program|cli)\b)/i.test(request) &&
        /(?:操作|入力|管理|アプリ|ツール|シミュレータ|\b(?:app|tool|todo|tracker|manager)\b)/i.test(request),
      goal:
        '命題から利用できるファイル形式を選び、成果物と受入手順を別々に作成して照合します。' +
        (languages.length ? '指定された言語も検査します。' : ''),
      notice: !live
        ? 'モックでは担当と引き継ぎだけを検査します。成果物の作成には実モデルが必要です。'
        : '単体で利用できるファイルと利用手順を作成し、検査結果を記録します。'
    };
  }
  const table =
    attachments.some(isTable) || (/\b(?:csv|tsv|jsonl?)\b|表を|データを/i.test(request) && input.files.length > 0);
  const summarize =
    /(集計|合計|件数|平均|統計|分析|可視化|グラフ|集約|analy[zs]e|summari[sz]e|aggregate|statistics)/i.test(request);
  let kind: keyof typeof kinds;
  if (
    !['code', 'translate', 'rewrite', 'convert', 'extract', 'review'].includes(purpose) &&
    ((table && (summarize || /添付資料の要件を満たし|集計表/.test(request))) ||
      (purpose === 'answer' && /(?:csv|tsv|jsonl?|添付データ).{0,12}(?:を集計|を分析|の統計)/i.test(request)))
  )
    kind = 'analysis';
  else if (
    webSearch &&
    purpose === 'answer' &&
    !documentRequested &&
    !outputFormat(request, purpose) &&
    !(attachments.length && proposal.prepare)
  )
    kind = 'research';
  else kind = category.at(-1) === 'mission.general' && !documentRequested ? 'general' : 'document';
  const [format, name, goal] = kinds[kind];
  if (format !== 'text' || kind === 'analysis') return {kind, format, name, goal};

  const intent = taxonomy.concepts['intent.' + purpose];
  if (purpose === 'brief' || purpose === 'procedure')
    return {
      kind,
      format,
      purpose,
      name: intent.name,
      goal: intent.definition,
      ...(!live ? {previewOnly: true} : {}),
      notice:
        purpose === 'brief'
          ? '制作指示書を文章で作成します。画像・映像・音声ファイルの制作は行いません。'
          : '手順と確認方法を文章で示します。コードやコマンドは実行しません。',
      useSource: true
    };
  const result = outputFormat(request, purpose);
  const count = requestedCount(request, purpose);
  const convert =
    purpose === 'convert' &&
    ['csv', 'json'].includes(result ?? '') &&
    (table || (input.source && /\b(?:csv|tsv|jsonl?)\b/i.test(request))) &&
    !/絞り込|抽出|並べ替|削除|追加|除外|集計|指定列|\b(?:filter|sort|select|remove|aggregate)\b/i.test(request);
  const previewOnly = !live && !convert;
  return {
    kind,
    format,
    name: intent?.name ?? name,
    goal: intent?.definition ?? goal,
    purpose,
    ...(previewOnly ? {previewOnly: true} : result ? {file: 'result.' + result} : {}),
    ...(convert ? {convert: true} : {}),
    ...(count > 0 && count <= 12 && !result && !previewOnly ? {count} : {}),
    ...(count > 12 && !result && !previewOnly
      ? {notice: '12件を超える一覧は複数の項目を各節にまとめます。件数はご確認ください。'}
      : {}),
    ...(['translate', 'rewrite', 'extract', 'review', 'convert', 'summary'].includes(purpose) ? {useSource: true} : {})
  };
}

export const isWriting = (kind: string | undefined) => ['analysis', 'general', 'document'].includes(kind ?? '');

// Stage IDs stay stable for replay, while the work, files, skill routing and
// terminal verifier are selected independently for each output family.
export function stagesFor(delivery: Delivery, defaults: Stages): Stages {
  if (delivery.goals) return computeStages(delivery);
  if (delivery.format === 'file') {
    if (!delivery.simulation) return defaults;
    // Keep the lightweight simulation profile separate from the source
    // generation costs. A dry run produces no file content.
    const simulation: Record<string, [number, number, number]> = {
      T1: [3, 110, 85],
      T2: [2, 200, 860],
      T3: [1, 130, 145],
      T4: [1, 85, 60]
    };
    return Object.fromEntries(
      Object.entries(defaults).map(([id, stage]) => {
        const name = id === 'T5' ? '模擬実行の検査' : stage[0];
        const [quality, input, output] = simulation[id] ?? [stage[4], stage[5], stage[6]];
        return [id, [name, stage[1], stage[2], stage[3], quality, input, output]];
      })
    );
  }
  const analysis = delivery.kind === 'analysis';
  const direct = !!delivery.file;
  const compose = direct ? '出力内容の作成' : analysis ? '集計結果の解説' : '本文の作成';
  return {
    T1: ['要件と根拠の整理', 'cap.design', [], ['spec.json'], 3, 360, 390],
    T2: [compose, 'cap.draft', ['T1'], ['draft.json'], 2, 680, 650],
    T3: [
      analysis ? '数値集計' : '論点の検討',
      'cap.analyze',
      ['T1'],
      ['findings.json', ...(analysis ? ['summary.csv'] : [])],
      2,
      430,
      275
    ],
    T4: [
      direct ? '指定形式での出力' : '回答の編集',
      'cap.merge',
      ['T2', 'T3'],
      ['answer.md', 'answer.json', ...(delivery.file ? [delivery.file] : [])],
      2,
      800,
      750
    ],
    T5: ['成果物の検査', 'cap.validate', ['T4'], ['tests.json'], 0, 0, 0]
  };
}
