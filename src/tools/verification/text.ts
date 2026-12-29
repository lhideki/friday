import type {
  Answer,
  Attachment,
  Check,
  Delivery,
  Files,
  Findings,
  FuzzyPolicy,
  Rating,
  Section
} from '../../contracts/index.ts';
import {missionParts, requiredPhrases, subjectNames} from '../../planning/mission.ts';
import {answerMarkdown} from '../../workflows/writing.ts';
import {comparisonFor, csvFor, summarizeTables} from '../computation/tabular.ts';
import {outputChecks} from '../computation/result.ts';
import {finalRatings, headingRating, readingRating} from './experience.ts';

// Measure only facts that the user supplied and the approved outline
// selected. The public record contains point numbers, never source text.
function coverage(files: Files, mission: string, attachments: Attachment[], answer: Answer, draft: Section[]) {
  const {source, instruction, directive} = missionParts(mission);
  if (
    /原文のまま|除外|省略|含めな|伏せ|匿名|字以内|文字以内|字ぴったり|短く|簡潔|exclude|omit|verbatim|redact|briefly/i.test(
      instruction
    )
  )
    return;
  const normalize = (s: string) => s.normalize('NFKC').replace(/([0-9]),(?=\d{3}(?:\D|$))/g, '$1');
  const numbers = (s: string) =>
    normalize(s)
      .match(
        /(?<!\d)[-+]?\d{1,15}(?:\.\d{1,8})?[ \t]{0,3}(?:万円|億円|円|ドル|%|件|名|人|年|月|日|時間|時|分|秒|個|台|回|冊|社|km|kg|cm)/gi
      )
      ?.map(v => v.replace(/\s/g, '')) ?? [];
  const facts = new Set(
    [directive, source, ...attachments.filter(f => f.kind === 'text').map(f => f.text ?? '')].flatMap(numbers)
  );
  // A restriction on a quoted name must also apply to the existing
  // inclusion detector ("記載しない" contains "記載"). Do not conflate
  // an independent restriction on external access with a redaction.
  // Remove only the restricted action, never the rest of its sentence:
  // the same clause can also say to leave a name out of the answer.
  const restrictions = instruction
    .replace(
      /(?:検索|調査|外部通信|外部アクセス)\s*[はがをも]?\s*(?:不要|禁止|しない|しません|せず|使わず|使いません|使わない|行わず|行わない)/g,
      ''
    )
    .replace(/\b(?:do not|without)\s+(?:search(?:ing)?|brows(?:e|ing)|research(?:ing)?|web search)\b/gi, '');
  const allowNames =
    !/例え|たとえ|例示|一例|場合|ならば|禁止|不要|せず|隠|削除|マスク|省[きいく]|別名|仮名|変え|置き換|含めず|(?:出さ|記さ|書か|使わ|載せ|入れ)(?:ず|な)|しな|しません|\b(?:do not|without|example)\b/i.test(
      restrictions
    );
  const requested =
    allowNames && /含め|明記|記載|言及|include|mention/i.test(instruction)
      ? Array.from(directive.matchAll(/「([^「」\n]{1,48})」|“([^“”\n]{1,48})”|"([^"\n]{1,48})"/g), m =>
          normalize(m[1] ?? m[2] ?? m[3])
        )
      : [];
  const original = normalize(draft.flatMap(s => [s.heading, s.body]).join('\n'));
  for (const name of allowNames ? subjectNames(directive) : []) {
    const value = normalize(name);
    if (original.includes(value)) requested.push(value);
  }
  const {points}: Findings = JSON.parse(files['spec.json']);
  const text = normalize(
    [answer.title, answer.summary, ...answer.sections.flatMap(s => [s.heading, s.body])].join('\n')
  );
  const used = new Set(numbers(text));
  const targets = new Map<string, {point: number; present: boolean}>();
  for (const [index, point] of points.entries()) {
    for (const value of numbers(point))
      if (facts.has(value) && !targets.has(value)) targets.set(value, {point: index + 1, present: used.has(value)});
    for (const value of requested)
      if (normalize(point).includes(value) && !targets.has(value))
        targets.set(value, {point: index + 1, present: text.includes(value)});
  }
  if (!targets.size) return;
  return {items: [...targets.values()], unsupported: [...used].filter(v => !facts.has(v)).length};
}

// Inspect only requests in the instruction. A quoted sample can supply
// the marker, but must not supply the instruction to reproduce it.
function requestedForm({instruction, directive}: ReturnType<typeof missionParts>) {
  const form =
    /(?:テンプレート|ひな形|雛形)を(?:(?:作成|用意|出力|生成|提供|執筆)し(?:て|(?=、))|作って|示して|記して|書いて)(?=ください|下さい|ほしい|欲しい|[、。,.!?\s]|$)/;
  const template = /(?:^|[.!?\n]\s*)(?:please )?(?:create|write|provide) (?:a |the )?template\b/i;
  const markers = new Set<string>();
  const literal =
    /[「『"“](\{\{[^}\n]{1,100}\}\}|\[要記入\]|\uFFFD)[」』"”](を(?:含めて|記載して|明記して)|で(?:示して|表して|記載して)|と(?:して|記して))(?=ください|下さい|ほしい|欲しい|[、。,.!?\s]|$)/g;
  for (const [, value, request] of directive.matchAll(literal))
    if (instruction.startsWith(request) || instruction.includes(' ' + request)) markers.add(value);
  return {template: form.test(instruction) || template.test(instruction), markers};
}

// A deliberately unfinished form, repeated heading or verbatim extract is
// not a drafting defect. Do not widen checks on these or on file contracts.
export function ordinaryProse(delivery: Delivery, mission: string) {
  if (
    delivery.file ||
    delivery.previewOnly ||
    delivery.convert ||
    !['general', 'document'].includes(delivery.kind) ||
    ['code', 'translate', 'extract', 'convert'].includes(delivery.purpose ?? '')
  )
    return false;
  const parts = missionParts(mission);
  const {instruction} = parts;
  if (/原文のまま|逐語|\bverbatim\b/i.test(instruction)) return false;
  const repeat = /(?:同じ|同一の)見出しを(?:使って|繰り返して)|見出しを(?:すべて)?(?:同一|同じ)にして/;
  const request = /(?:^|[.!?\n]\s*)(?:please )?repeat the same heading\b/i;
  const {template, markers} = requestedForm(parts);
  return !template && !markers.size && !repeat.test(instruction) && !request.test(instruction);
}

export function textChecks(
  files: Files,
  mission: string,
  attachments: Attachment[],
  delivery: Delivery,
  checkProse = false,
  policy?: FuzzyPolicy,
  measureCoverage = false
): Check[] {
  const {kind} = delivery;
  const answer: Answer = JSON.parse(files['answer.json']);
  const checks: Check[] = [];
  const check = (name: string, ok: unknown, target = 'T4') => checks.push({name, ok: Boolean(ok), target});
  check('見出しと要約があります', answer.title.trim() && answer.summary.trim());
  check(
    '本文の各節に内容があります',
    answer.sections.length && answer.sections.every(s => s.heading.trim() && s.body.trim())
  );
  if (
    policy &&
    !delivery.file &&
    !delivery.previewOnly &&
    answer.sections.length &&
    !/改行(?:せず|なし|不要|しない)|原文のまま|詩|俳句|短歌|歌詞|字以内|字ぴったり|verbatim|poem|haiku/i.test(
      missionParts(mission).instruction
    )
  ) {
    const ratings = finalRatings(policy, answer.sections);
    ratings.forEach((fuzzy, i) => {
      checks[i].fuzzy = fuzzy;
    });
  }
  check('回答と Markdown が一致します', answerMarkdown(answer) === files['answer.md']);
  const draft = JSON.parse(files['draft.json']).sections as Section[];
  if (!delivery.file && !delivery.previewOnly && !answer.simulated && ['general', 'document'].includes(kind)) {
    const phrases = requiredPhrases(mission);
    if (phrases.length) {
      const fields = [answer.title, answer.summary, ...answer.sections.flatMap(s => [s.heading, s.body])];
      const missing = phrases.filter(value => !fields.some(field => field.includes(value)));
      // The writer sees the original request, the editor only a masked copy
      // and prior work. Do not echo any requested phrase in public feedback.
      if (missing.some(value => !draft.some(s => s.heading.includes(value) || s.body.includes(value))))
        check('回答に不足した必須語句を原稿に含めてください', false, 'T2');
      check(
        missing.length
          ? '回答に必須語句が不足しています。原稿と照合してください'
          : '回答に指定された必須語句がすべて含まれています',
        !missing.length
      );
    }
  }
  if (
    measureCoverage &&
    !delivery.file &&
    !delivery.previewOnly &&
    !delivery.count &&
    ['general', 'document'].includes(kind) &&
    ['answer', 'summary', 'explain', 'compare', 'plan'].includes(delivery.purpose ?? '')
  ) {
    const result = coverage(files, mission, attachments, answer, draft);
    if (result) checks.push({name: '原資料と設計の要点を回答と照合しました', target: 'T4', ok: true, coverage: result});
  }
  outputChecks(check, delivery, answer, files, attachments, mission);
  const findings: Findings = JSON.parse(files['findings.json']);
  check(
    '原稿の各節に内容があります',
    draft.every(s => s.body.trim()),
    'T2'
  );
  check(
    '独立した検討結果を受け取りました',
    findings.points.some(p => p.trim()),
    'T3'
  );
  if (checkProse) {
    check(
      '見出しの重複がありません',
      new Set(answer.sections.map(s => s.heading.trim())).size === answer.sections.length
    );
    const {template, markers} = requestedForm(missionParts(mission));
    if (!template) {
      const bodies = answer.sections.map(s => s.body).join(' ');
      const slots = bodies.match(/\{\{[^}]*\}\}|\[要記入\]/g) ?? [];
      check(
        '本文に未展開のテンプレートがありません',
        slots.every(slot => markers.has(slot))
      );
    }
    if (!markers.has('\uFFFD')) check('文字化けを示す置換文字がありません', !files['answer.md'].includes('\uFFFD'));
  }
  if (kind === 'analysis') {
    const table = summarizeTables(attachments, mission);
    check('元データと件数・集計値が一致します', JSON.stringify(table) === JSON.stringify(findings.table), 'T3');
    check('出力する CSV と集計表が一致します', csvFor(table) === files['summary.csv'], 'T3');
    check('回答に同じ集計値を掲載しました', JSON.stringify(table) === JSON.stringify(answer.table));
    if (answer.comparison || comparisonFor(table))
      check(
        'グラフの区分と合計値が一致します',
        JSON.stringify(comparisonFor(table)) === JSON.stringify(answer.comparison)
      );
  }
  return checks;
}

export function readerChecks(files: Files, policy?: FuzzyPolicy, needsFindings = true): Check[] {
  const {sections}: {sections: Section[]} = JSON.parse(files['draft.json']);
  const points = needsFindings ? JSON.parse(files['findings.json']).points : [];
  const ratings: Record<number, Rating> = policy
    ? {1: readingRating(policy, sections), 3: headingRating(policy, sections)}
    : {};
  const entries: [string, boolean][] = [
    ['読み始める見出しがあります', sections.length > 0],
    ['各節に本文があります', sections.every(s => !!s.body.trim())],
    ['確認事項が記録されています', points.length > 0],
    ['見出しが区別できます', new Set(sections.map(s => s.heading)).size === sections.length],
    ['未記入の仮置き文字がありません', sections.every(s => !/\{\{[^}]*\}\}/.test(s.body))]
  ];
  return entries.map(([name, ok], i) => ({name, ok, ...(ratings[i] ? {fuzzy: ratings[i]} : {})}));
}
