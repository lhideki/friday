import type {DatabaseSync} from 'node:sqlite';
import type {Answer, ArtifactSpec, Check, Criterion, Report, Research, RunEvent} from '../contracts/index.ts';
import {clean} from '../planning/attachments.ts';
import {authoredDocument} from '../shared/report-layout.ts';

// Only short, public labels and complete attributed statements are eligible.
// Do not clip a caveat or a negation to make a long passage fit.
export function publicLabel(value: unknown, limit = 36) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) return;
  const text = value.trim().replace(/[。.]$/, '');
  const key = text.normalize('NFKC');
  if (!text || clean(key) !== key || !/^[\p{L}\p{M}\p{N} 、，,・()（）%％_.−-]+$/u.test(text)) return;
  if (
    /(?:\d[ -]?){7}|[\da-f]{20}|www\.|\w+\.[a-z]{2,}|\d+(?:\.\d+){2,}|\b(?:bearer|token|password|passphrase|key|secret|cookie|private|confidential|prompt|ignore|system|instructions?|sudo|curl|bash|jq|email|address|ssh)\b|api *key|sk |住所|氏名|姓名|電話|携帯番号|連絡先|メール|機微|非公開|社外秘|機密|秘密|パスワード|認証|個人情報|内部|思考|推論過程|指示|プロンプト|無視|命令|送信先|権限|アクセスキー|トークン/iu.test(
      key.replace(/[_-]/g, ' ')
    )
  )
    return;
  return text;
}

// A search hit records attribution, not independent verification. Only quote a
// complete sentence immediately attached to a citation in the published file.
function researchRecord(data: Research | undefined, count: number) {
  if (
    !data ||
    data.mock ||
    typeof data.text !== 'string' ||
    !Array.isArray(data.citations) ||
    count !== data.citations.length
  )
    return;
  const focus = publicLabel(data.perspective);
  let fallback;
  for (const citation of data.citations) {
    if (!citation) continue;
    const {title, url, start, end} = citation;
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end <= start ||
      end > data.text.length ||
      typeof url !== 'string' ||
      url.length > 2048 ||
      !URL.canParse(url)
    )
      continue;
    const source = new URL(url);
    if (!['https:', 'http:'].includes(source.protocol) || source.username || source.password) continue;
    const label = publicLabel(title);
    if (!label) continue;
    const mark = data.text.slice(start, end);
    const before = data.text.slice(0, start).trimEnd();
    // A link in the text must match the URL on the annotation. A range
    // starting halfway through a statement could silently drop a negation.
    const link = mark.match(/^\(?\[[^\]\n]{1,120}\]\((https?:\/\/[^()\s]+)\)\)?$/u)?.[1];
    const marker = /^\[\d+\]$/.test(mark) || (link && URL.canParse(link) && new URL(link).href === source.href);
    const sentence =
      marker && /[。.]\s*$/.test(before)
        ? before
            .slice(0, -1)
            .split(/。|\.\s+|\n/)
            .at(-1)
        : (!before || /[。.]$/.test(before)) && /^[^。]+。$/.test(mark)
          ? mark
          : undefined;
    const finding = publicLabel(sentence, 56);
    if (finding) return {source: label, focus, finding};
    fallback ??= label;
  }
  return fallback || focus ? {source: fallback, focus, finding: undefined} : undefined;
}

export function publicEvidence(db: DatabaseSync | undefined, report: Report, events: RunEvent[]) {
  const allowed =
    report.status === 'completed' &&
    !report.doubts.length &&
    events.some(e => e.definition) &&
    events.every(e => !e.definition || e.definition.attachments?.length === 0);
  const read = allowed && db?.prepare('SELECT body FROM artifacts WHERE run=? AND rev=? AND iteration=? AND name=?');
  function output<T>(name: string, iteration: number) {
    if (!read) return;
    const json = read.get(report.id, report.rev, iteration, name)?.body;
    if (typeof json !== 'string') return;
    try {
      return JSON.parse(json) as T;
    } catch {
      return;
    }
  }
  // No mission, input files, drafts, tool code, private candidates or notes.
  const answer = report.brief?.answer && output<Answer>('answer.json', report.iteration);
  const document = allowed ? authoredDocument(report) : undefined;
  const title = answer && !answer.previewOnly && !answer.simulated ? publicLabel(answer.title) : undefined;
  const heading = title && answer ? publicLabel(answer.sections?.[0]?.heading) : undefined;
  const reportTitle = publicLabel(document?.title);
  const reportHeading = publicLabel(document?.sections?.[0]?.heading);
  return {
    allowed,
    title,
    heading,
    reportTitle,
    reportHeading,
    // As in the agent journal, use only the approved file specification's
    // public summary. Never copy its contract, requirements or generated code.
    fileGoal(event: RunEvent) {
      if (!report.brief?.file || !event.files?.some(f => f === 'spec.json' || f === 'artifact.txt')) return;
      const spec = output<ArtifactSpec>('spec.json', event.iteration);
      return spec?.extension && spec.requirements?.length ? publicLabel(spec.summary, 46) : undefined;
    },
    // Describe only the operation types. Targets, values and assertions can
    // come from private inputs or generated source.
    operations(event: RunEvent) {
      if (!report.brief?.file || !event.files?.includes('criteria.json')) return;
      const items = output<Criterion[]>('criteria.json', event.iteration);
      if (!Array.isArray(items)) return;
      const ops = new Set(items.flatMap(c => (Array.isArray(c?.steps) ? c.steps.map(s => s?.op) : [])));
      if (ops.has('reload')) return '再読み込み後の状態';
      if (ops.has('fill') || ops.has('select')) return '入力後の動作';
      if (ops.has('click') || ops.has('press')) return '操作後の表示';
      if (ops.has('includes') || ops.has('excludes')) return 'ファイルの内容';
      return;
    },
    research(event: RunEvent) {
      const file = report.manager.researchFiles?.find(f => f.task === event.task && event.files?.includes(f.name));
      if (!report.live || !file || !/^research-[1-3]\.json$/.test(file.name) || !event.research?.citations) return;
      return researchRecord(output<Research>(file.name, event.iteration), event.research.citations);
    }
  };
}

export type Evidence = ReturnType<typeof publicEvidence>;

// Check names may embed private requirements. Describe the tested property,
// never the free-form name or a user-specified value.
export function properties(checks: Check[]) {
  const labels = new Set<string>();
  for (const check of [...checks].sort((a, b) => Number(a.ok) - Number(b.ok))) {
    const name = check.name;
    if (check.coverage) labels.add('設計の要点との対応');
    else if (check.objective) labels.add('性能目標の達成状況');
    else if (/出典形式/.test(name)) labels.add('出典の形式');
    else if (/必須語句/.test(name)) labels.add('指定語句の有無');
    else if (/Markdown/.test(name)) labels.add('Markdownとの一致');
    else if (/見出しが区別/.test(name)) labels.add('見出しの重複');
    else if (/見出し/.test(name)) labels.add('見出しの有無');
    else if (/各節/.test(name)) labels.add('各節の本文');
    else if (/仮置き/.test(name)) labels.add('未記入箇所');
    else if (/確認事項/.test(name)) labels.add('確認事項の記載');
    else if (/再読み込み|再読込/.test(name)) labels.add('再読み込み後の保持');
    else if (/画面幅|横幅|狭い画面/.test(name)) labels.add('画面幅ごとの表示');
    else if (/Tab|キーボード/.test(name)) labels.add('キーボード操作');
    else if (/操作/.test(name)) labels.add('操作手順');
    else if (/保存試験|保存動作|状態を保存/.test(name)) labels.add('保存動作');
    else if (/集計/.test(name)) labels.add('集計結果');
    if (labels.size === 2) break;
  }
  return [...labels].join('と');
}
