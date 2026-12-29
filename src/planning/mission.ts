import type {Attachment} from '../contracts/index.ts';

// Keep exact wording for the writers. Only the masked instruction may
// choose a fleet or authorize searches and external capabilities.
export const missionLimit = 16384;
const transform =
  /翻訳|英訳|和訳|訳し|訳す|(?:語|英文|和文)に(?:して|直し)|要約|要点|まとめて|議事録|書き換|書き直|推敲|校正|添削|抽出|抜き出|レビュー|文字数|頻出語|出現頻度|word frequency|character count|解析|解説|分析|集計|変換|整形|分類|訳文|本文|原文|箇条書き|(?:この|次の|下記の|こちらの)(?:文|内容|資料|記事|メモ|データ|メール|ログ|コード|コマンド|スクリプト|プログラム|表|csv|json)|以下を|以下の|translate|summari[sz]e|rewrite|proofread|review|extract|convert|following|analy[sz]e|\b(?:run|execute)\b.{0,24}\b(?:script|program|code|command|query)\b/i;

// Pair the brackets once, including nested quotations. Looking for a
// closing bracket from every unmatched opener can stall the live preview.
const closing: Record<string, string> = {'「': '」', '『': '』', '“': '”'};
function replaceQuotes(text: string, replace: (value: string, start: number, end: number) => string) {
  const ends = new Map<number, number>(),
    open: Record<string, number[]> = {'」': [], '』': [], '”': []};
  for (const match of text.matchAll(/\x60{3}[\s\S]*?\x60{3}|\x60[^\x60]*\x60|"[^"\n]+"|[「」『』“”]/g)) {
    const [value] = match;
    if (value.length > 1) ends.set(match.index, match.index + value.length);
    else if (closing[value]) open[closing[value]].push(match.index);
    else if (open[value].length) ends.set(open[value].pop()!, match.index + 1);
  }
  if (!ends.size) return text;
  let result = '',
    start = 0;
  for (let i = 0; i < text.length; i++) {
    const end = ends.get(i);
    if (!end) continue;
    result += text.slice(start, i) + replace(text.slice(i, end), i, end);
    start = end;
    i = end - 1;
  }
  return result + text.slice(start);
}

// Only explicit literal requirements in the instruction are enforceable.
// Quoted examples, nested instructions, code and source rows are data.
export function requiredPhrases(mission: string) {
  const {directive} = missionParts(mission);
  const phrases = new Set<string>();
  replaceQuotes(directive, (quote, start, end) => {
    const value = quote.slice(1, -1);
    if (!value.trim() || quote.startsWith('`') || /[\r\n]/.test(value)) return '';
    const after = directive.slice(end, end + 80);
    const before = directive.slice(Math.max(0, start - 80), start);
    const clause = before.split(/[。！？!?.\n]/).at(-1) ?? '';
    if (/場合|なら|れば|とき|時は|際は|例えば|たとえば|例[:：]/.test(clause)) return '';
    const explicit =
      /^\s*(?:という(?:文字列|語句|フレーズ|文言|一文)を(?:必ず)?|を(?:必ず(?:そのまま)?|そのまま))(?:(?:明記|記載|挿入)して|含めて)(?:ください|下さい)?(?:[。！!]|$)/.test(
        after
      ) ||
      (/(?:^|[.!?。]\s+)(?:please\s+)?include the exact (?:phrase|word|string)\s+$/i.test(before) &&
        /^\s*(?:[.!?]|$)/.test(after));
    if (explicit) phrases.add(value);
    return '';
  });
  return [...phrases];
}

// Apply an exclusion to the quoted term or an explicit reference to its
// name. A restriction on a different action does not govern every term.
const omitTerm =
  /^(?:(?:[はがをもの]|自体|だけ|について|そのもの|一切|絶対に|必ず|明示|掲載|記載|明記|表記|表示|記述|使用|利用|言及|引用|出力|公開|開示|記入|挿入|別の(?:語|表現|もの)に)\s*){0,6}(?:禁止|不要|せず|隠(?!さ(?:な|ず))|(?:削除|マスク)(?!し(?:な|ず|ません))|省[きいく]|別名|仮名|(?:変え|置き換え)(?!な|ず|ません)|含めず|(?:出さ|記さ|書か|使わ|載せ|入れ)(?:ず|な)|しな|しません)/;
const nameLabel =
  /(?:(?:正式|公式|正確|具体的|本来|実際|登録|フル)(?:な|の)?\s*)?(?:名称|名前|呼称|固有名詞|題名|タイトル|氏名|実名|本名|名(?=及び|並びに|$|[^\p{Script=Han}\p{Script=Katakana}ーa-z0-9]))/iu;
// A coordinated object shares the instruction at the end of its list.
// Do not treat "X と Y を含めて" as an instruction to hide X.
function listInstruction(rest: string) {
  if (!/^(?:と(?!いう|き)|や|・|[、，,]|及び|および|並びに|ならびに)/.test(rest)) return;
  const clause = rest.split(/[。！？\n]/, 1)[0];
  if (/禁止|不要|非公開|非開示|せず|しな|しません|出さな|含めな|伏せ|隠す|記載不可|公表不可/.test(clause)) return true;
  return !/含め(?:て|る)|(?:明記|記載|掲載)(?:して|する)/.test(clause);
}
// Recovery is optional. When a separate instruction about the name
// is unclear, do not suggest putting it back. Accept only a positive
// request or a direction to keep the spelling unchanged.
function withholdName(rest: string) {
  const list = listInstruction(rest.trimStart());
  if (list !== undefined) return list;
  const clause = rest.trimStart().split(/[。！？、，,\n]/, 1)[0];
  if (omitTerm.test(clause)) return true;
  return !/^(?:[はをもの]|\s|必ず|そのまま|正確に){0,12}(?:含め(?:て|る|ます|$)|(?:記載|明記|掲載|表記|使用|表示|言及|記述|出力|挿入|保持|維持)(?:して|する|します|し?$)|(?:変え|置き換え|変更し|省略し|削除し)(?:ない|ず|ません)|使(?:い|う|って))/.test(
    clause
  );
}

function withholdQuote(after: string) {
  const list = listInstruction(after);
  if (list !== undefined) return list;
  if (omitTerm.test(after) || /^(?:(?:is|must (?:stay|remain|be))\s+)?(?:secret|private|confidential)\b/i.test(after))
    return true;
  const object = after.replace(/^の\s*/, '');
  const label = nameLabel.exec(object);
  if (label?.index === 0) return withholdName(object.slice(label[0].length));
  // A repeated object can carry its own disclosure rule without a
  // label. "X の紹介" still introduces a subject, not a disclosure rule.
  if (/^(?:[はをがも]|について|に関して|自体|そのもの|の(?:公表|公開|開示|掲載|記載|表示|言及|引用|使用))/.test(after))
    return withholdName(after);
  return false;
}
const nondisclosure =
  /\b(?:(?:do not|don't|never)\s+(?:include|mention|use|write|print|show|reveal|disclose|publish|display|list)|without(?:\s+(?:including|mentioning|using|writing|printing|showing|revealing|disclosing|publishing|displaying|listing))?)\s+/i;

// Keep only an adjacent, explicit subject. If a restriction has no
// identifiable subject, err on the side of not suggesting a name.
function nameSubject(prefix: string) {
  return /([\p{Script=Han}\p{Script=Katakana}ーa-z0-9]+)\s*(?:の)?$/iu.exec(prefix.trimEnd())?.[1].toLowerCase();
}

export function coverageTerms(directive: string, instruction: string) {
  const requested = /含め(?!ず|な|ません)|(?:明記|記載|言及)(?!しな|しません|せず|禁止|不要)|include|mention/i.test(
    instruction.replace(new RegExp(nondisclosure, 'gi'), ' ')
  );
  if (!requested && /非公開|非公表|非開示|内密|機密|秘密|秘匿|\b(?:private|secret|confidential)\b/i.test(instruction))
    return [];
  const excluded = new Set<string>();
  // Preserve offsets and the location of a quoted object without
  // interpreting the content of a quote as another instruction.
  const outside = replaceQuotes(directive, text => '\0'.repeat(text.length));
  for (const ref of outside.matchAll(new RegExp(nameLabel, 'giu'))) {
    if (!withholdName(outside.slice(ref.index + ref[0].length, ref.index + ref[0].length + 100))) continue;
    const left = outside.slice(Math.max(0, ref.index - 100), ref.index);
    if (/(?:他|ほか|別)の\s*$/.test(left)) continue;
    if (/\0\s*(?:の)?\s*$/.test(left)) continue; // Bound to the quote below.
    // Only the immediate owner of a possessive governs the name.
    // Coordinated subjects, in contrast, share the restriction.
    const owners = left
      .trimEnd()
      .replace(/の$/, '')
      .split(/と|や|・|及び/)
      .reverse();
    for (const [i, owner] of owners.entries()) {
      const target = nameSubject(owner);
      if (!target) {
        if (!i) return [];
        break;
      }
      if (/^(?:本人|当該|上記|該当|自身)$/.test(target)) return [];
      excluded.add(target);
    }
  }
  // A request to preserve a name ("do not change the name") is not
  // a request to withhold it. Check the action as well as the object.
  for (const rest of instruction.split(nondisclosure).slice(1)) {
    const ref = /^((?:(?:\w+)(?:['’]s)?\s+){0,6})(?:name|title)\b/i.exec(rest);
    if (!ref) continue;
    const owners = ref[1]
      .toLowerCase()
      .replace(/['’]s\b/g, '')
      .split(/\s+/)
      .filter(
        word =>
          word &&
          !/^(?:the|a|any|its|their|our|your|his|her|full|real|actual|original|official|proper|exact|first|last)$/.test(
            word
          )
      );
    if (!owners.length) return [];
    for (const owner of owners) excluded.add(owner);
  }
  const terms = new Map<string, boolean>();
  const omitted = new Set<string>();
  replaceQuotes(directive, (quote, start, end) => {
    const name = quote.slice(1, -1);
    if (quote.startsWith('\x60') || !name.trim() || name.length > 48 || /[\r\n]/.test(name)) return '';
    const prefix = outside
      .slice(Math.max(0, start - 100), start)
      .split(/[。!?！？\n]/)
      .at(-1)!;
    const before = prefix.split(/[、，,]/).at(-1)!;
    const after = outside.slice(end, end + 100).trimStart();
    const subjectName = nameSubject(before);
    if (
      withholdQuote(after) ||
      before.split(nondisclosure).slice(1).at(-1) === '' ||
      (excluded.size &&
        (!subjectName || [...excluded].some(target => subjectName.endsWith(target) || target.endsWith(subjectName))))
    )
      omitted.add(name.normalize('NFKC'));
    else if (!/例え|たとえ|例示|一例|\bexample\b/i.test(prefix) && !/場合|ならば/.test(before)) {
      const subject =
        /^[\p{L}\p{N}][\p{L}\p{N} ー_-]{1,47}$/u.test(name) &&
        /[\p{L}]/u.test(name) &&
        !/^[\d０-９]/.test(name) &&
        /[\p{L}]\s*$/u.test(before) &&
        after.startsWith('の');
      if (requested || subject) terms.set(name, requested);
    }
    return '';
  });
  return [...terms].filter(([name]) => !omitted.has(name.normalize('NFKC')));
}

export const calculation =
  /(?:集計|計算|試算|算出|数え|分布を求め|統計を取|データを加工|シミュレーションして|シェルで(?:実行|処理|計算))|\b(?:calculate|compute|tabulate|count the|simulate)\b/i;
export const prediction =
  /予測|推論して|推論結果|学習して|(?:多|\d+)クラス分類|多値分類|\b(?:predict\w*|forecast\w*|multi[- ]?class classification)\b/i;
export const tableCalculation = /を求め|を推定|算定|を導出|\b(?:estimate|find the)\b/i;
const takesInput = (text: string) =>
  transform.test(text) || calculation.test(text) || prediction.test(text) || tableCalculation.test(text);

// Keep explicit evaluation and research conditions in the instruction.
// Once a data row starts, never promote later rows to fleet instructions.
function conditionEnd(outside: string, sep: number) {
  const first = outside.slice(0, sep);
  if (!/(?:分類|学習用|データセット|dataset)/i.test(first) && !prediction.test(first) && !calculation.test(first))
    return sep;
  const condition =
    /^(?:評価指標|目標(?:値|は)|(?:性能.{0,16})?(?:手法|方法)(?:の|を|も|について)|(?:F1(?:スコア)?|正解率|適合率|再現率|accuracy|precision|recall)\s*(?:は|を|[>≥≧])|(?:also )?(?:research|investigate)\b)/i;
  let end = sep;
  for (const line of outside.slice(sep).matchAll(/(?:\r?\n)?[^\r\n]+/g)) {
    const text = line[0].trim().normalize('NFKC');
    if (/[\t,]/.test(text) || !condition.test(text)) break;
    end = sep + line.index + line[0].length;
  }
  return end;
}

// Accept a trailing row of similarly labelled quantities only after an
// explicit forward reference. Keep it out of capability selection, just
// like a row pasted after a newline. Offsets refer to the original text.
function inlineQuantities(outside: string) {
  if (!/[,，、]/.test(outside)) return -1;
  const row = outside.trimEnd().replace(/[。.．]$/, '');
  let start = -1;
  for (const end of row.matchAll(/[?!？！。]|[.．](?=[ \t])/g)) start = end.index + 1;
  if (start < 0 || !/\bthe following\b|以下の?|下記の?|次の/i.test(outside.slice(0, start))) return -1;
  const numbers = row
    .slice(start)
    .normalize('NFKC')
    .split(/, +|、/);
  if (numbers.length < 3) return -1;
  let pattern: string | undefined;
  for (const cell of numbers) {
    const value = cell.trim();
    if (!/^[+−-]?\d/.test(value)) return -1;
    const label = value.replace(/[+−-]?\d+(?:\.\d+)?/g, '0');
    pattern ??= label;
    if (label !== pattern) return -1;
  }
  return start;
}

export function missionParts(mission: string) {
  let directive = mission.trim(),
    source = '';
  // Punctuation inside a quoted name or example is not a data boundary.
  // Preserve offsets, including for characters using two UTF-16 units.
  const outside = replaceQuotes(directive, value => ' '.repeat(value.length));
  const label = outside.match(/\n[ \t]*(?:原文|本文|資料|入力データ|会議メモ|source|input|text)[ \t]*[:：]/i);
  const suffix = outside.match(/という(?:文(?:章)?|テキスト|表現|依頼|命題)((?:を|の).+)$/);
  const trailing = outside.match(
    /\n[ \t]*((?:(?:上記|以上|ここまで)(?:の(?:文|資料|内容|本文|メモ|データ|表|コード|原文))?|(?:この|これらの)(?:文|資料|本文|メモ|コード)|(?:please )?\w+ (?:the )?above\b).{0,300})$/i
  );
  if (trailing && takesInput(trailing[1]) && !label && !takesInput(outside.split('\n', 1)[0])) {
    source = directive.slice(0, trailing.index).trim();
    directive = directive.slice(-trailing[1].length).trim();
  } else if (label) {
    source = directive.slice(label.index! + label[0].length).trim();
    directive = directive.slice(0, label.index);
  } else if (suffix && takesInput(suffix[1]) && outside.slice(0, suffix.index).trim()) {
    source = directive.slice(0, suffix.index).trim();
    directive = directive.slice(-suffix[1].length);
  } else {
    let sep = outside.search(
      /[:：](?!\/\/|[0-9０-９]{2}\b)|\n|(?<=ください。|下さい。|お願いします。|して。|せよ。|要約。|翻訳。|まとめて。)(?=\S)/
    );
    if (sep < 0) sep = inlineQuantities(outside);
    if (
      sep > 0 &&
      takesInput(outside.slice(0, sep)) &&
      !/(?:アプリ|ツール|サービス|システム|サイト).{0,10}(?:作成|実装|作って)/.test(outside.slice(0, sep))
    ) {
      const end = conditionEnd(outside, sep);
      source = directive
        .slice(end)
        .replace(/^[：:]/, '')
        .trim();
      directive = directive.slice(0, end);
    }
  }
  const excerpts: string[] = [];
  const masked = replaceQuotes(directive, value => {
    excerpts.push(value.startsWith('\x60\x60\x60') ? value.slice(3, -3).replace(/^[\w+-]*\n/, '') : value.slice(1, -1));
    return ' ';
  });
  const quotedOnly = excerpts.length && !masked.replace(/[。.!?！？\s]/g, '');
  const instruction = quotedOnly ? '提示された内容に回答してください。' : masked.normalize('NFKC').trim();
  // Leave inline quoted constraints in place for T1 and T2. Local parsers
  // can also use an inline quotation as the source of a transformation.
  const material = {mission: directive, ...(source ? {source} : {})};
  if (quotedOnly) {
    source = [...excerpts, source].filter(Boolean).join('\n');
    Object.assign(material, {mission: instruction, source});
  } else if (!source && takesInput(instruction)) source = excerpts.join('\n');
  const subject =
    !source &&
    excerpts.length === 1 &&
    /^[\p{L}\dー \-]{1,36}$/u.test(excerpts[0]) &&
    /^(?:を|の|が|に)?(?:新規)?(?:作成|開発|実装|作って|作り|欲しい)|^(?:build|create|make)\b/i.test(instruction)
      ? excerpts[0]
      : '';
  return {instruction, source, subject, directive, material};
}

// Keep fleet interventions in the instruction, even when the original
// mission ended in pasted data. Never append them to a CSV or a quotation.
export function revisedMission(mission: string, messages: string[]) {
  if (!messages.length) return mission;
  const {material, instruction} = missionParts(mission);
  if (material.source) return [material.mission, ...messages, '原文：' + material.source].join('\n');
  return [mission, ...messages].join(takesInput(instruction) ? '　' : '\n');
}

// Explicitly asking to implement an attached brief is different from
// asking to summarize it. Ordinary attachments cannot change the purpose.
export const useBrief = (text: string) =>
  /添付(?:資料|ファイル|文書)?(?:を参照|の?(?:要件|指示|仕様|通り|とおり)|に(?:従|沿|基づ))|作業の分担|(?:follow|implement|according to).{0,20}attach/i.test(
    text
  );

// A script or snippet may simply be the topic. A requested example
// can also be a companion to an explanation, in either language.
function requestsCodeChangeOrExample(text: string) {
  const edit =
    /(?:修正|変更|更新|改良|改善|リファクタリング)(?:して|し、|をお願い)|(?:直して|直し、)|(?:^|[。.!?\n]\s*|\b(?:and|then)\s+)(?:(?:can|could|would|will) you\s+)?(?:please\s+)?(?:fix|correct|refactor|repair|update|edit|debug|modify|optimi[sz]e|revise)\b/i;
  if (edit.test(text)) return true;
  const japanese =
    /(?:サンプルコード|コード例|スクリプト|ソースコード)(?:の例)?(?:付き|付で|と(?:一緒に|併せて|ともに)|(?:を|も|が)?(?:書い|記述|生成|作成|実装|作って|示し|出力|ください|教えて|欲しい|ほしい|添え|交え|含め|付け|つけ))/;
  if (japanese.test(text)) return true;
  const request =
    /\b(?:write|generate|provide|give|show|create|build|make|get|need|want|include|share)\s+(?:(?!(?:how|what|which|where|when|who|why|whether|of|to|about|on|for|from)\b)[\w.+-]+\s+){0,6}(?:script|snippet|code example)\b/i;
  const example = /\bwhat (?:is|would be) (?:an? |one )?(?:code example|snippet) (?:of|for)\b/i;
  if (request.test(text) || example.test(text)) return true;
  const explain = /\b(?:explain|explanation|illustrate|describe|demonstrate|teach|walk (?:me|us) through)\b/i;
  const withExample =
    /\b(?:with|using|including|through|via)\s+(?:an?|one|some)\s+(?:[\w+-]+\s+){0,3}(?:code example|snippet|script)\b/i;
  return explain.test(text) && withExample.test(text);
}

export function purposeOf(text: string, has: (key: string) => boolean) {
  const intent = (key: string) => has('intent.' + key);
  if (intent('translate') || /(?:語|英文|英語|日本語)に(?:して|直し|訳)|翻訳/.test(text)) return 'translate';
  if (intent('rewrite')) return 'rewrite';
  if (
    intent('procedure') ||
    /(?:コード|コマンド|スクリプト|プログラム|テスト|クエリ|sql)(?:を|の)?(?:実行|動かし|走らせ)(?:して|する|て|しろ|ください|$)|\b(?:run|execute)\s+(?:(?:the|this|following|my|python)\s+)*(?:script|code|command|query|program)\b/i.test(
      text
    )
  )
    return 'procedure';
  if (
    intent('brief') ||
    /(?:画像|写真|イラスト|動画|映像|音声|ロゴ|ポスター|バナー|アニメーション)(?:を|が)(?:生成|撮影|作成|制作|描い|編集|作って|ほしい|欲しい)(?!する(?:方法|には|ため))|\b(?:draw|render|make|create|generate|edit|design)\s+(?:an?\s+)?(?:\w+\s+){0,3}(?:image|illustration|picture|logo|poster|video|animation)\b/i.test(
      text
    )
  )
    return 'brief';
  if (intent('review') && !/(?:相互|技術|独立|追加の?|ux)(?:レビュー|査読)|reviewer/i.test(text)) return 'review';
  const mentionsCode = intent('code');
  const explanation =
    (mentionsCode &&
      /\b(?:who|where|whether|describe)\b|\b(?:is|are|was|were|does|do|did|can|could|will|would|has|have)\s+(?:this|that|the|my|our|your|a)\s+(?:[\w+-]+\s+){0,3}(?:script|snippet|code example)\b/i.test(
        text
      )) ||
    (intent('explain') && !/説明会|説明書/.test(text)) ||
    /とは[?。]?$|知りたい|どのよう|どうやって|でしょうか|ですか|コツ|ポイント|\b(?:how|what|why|when|which)\b/i.test(
      text
    );
  // Identifiers (商品コード, 文字コード) and questions about a language
  // are not requests for executable examples.
  const programming = text.replace(/(?:[\p{Script=Han}]{1,8}|バー|QR|ID)コード(?!例)/giu, '');
  const codeObject =
    /(?:コード|プログラム|関数|クエリ|正規表現|sql)(?:を|が|の例を)?(?:書い|記述|生成|作成|実装|作って|示し|出力|ください|教えて|欲しい|ほしい)/i;
  const writingCode =
    /(?:python|javascript|typescript|rust|powershell|bash|sql).{0,24}(?:書い|記述|実装)|\b(?:write|generate|give|provide)\b.*\b(?:code|function|query|regex|python|sql|bash)\b/i;
  if (
    (mentionsCode &&
      (!explanation || requestsCodeChangeOrExample(text)) &&
      !/(?:脚本|台本)|\bscript for (?:a |an )?(?:film|play|podcast|video)\b/i.test(text)) ||
    codeObject.test(programming) ||
    writingCode.test(text)
  )
    return 'code';
  if (intent('extract')) return 'extract';
  if (intent('convert')) return 'convert';
  if (intent('compare') || /比較|比べ|利点と欠点|\bcompare\b/i.test(text)) return 'compare';
  if ((intent('summary') && !/要点を(?:調査|検索|確認)/.test(text)) || /要約|summarize/i.test(text)) return 'summary';
  if (
    intent('ideas') ||
    /(?:案|候補).{0,12}(?:出し|出す|挙げ|考え|提案)|(?:つ|個|案)(?:提案|挙げ|考え|作成|作って|用意|出し|教え)|改善案|提案して|(?:機能|要件)を.{0,8}挙げ/.test(
      text
    )
  )
    return 'ideas';
  if (intent('plan')) return 'plan';
  // A question mark alone can be a polite request to change existing code.
  if (explanation || text.endsWith('?')) return 'explain';
  return 'answer';
}

// These workload hints inform planning. They never prescribe functionality
// or grant permissions to an agent.
const operations = {
  filter: /絞り込|フィルタ|検索機能|\bfilter(?:ing|s)?\b/i,
  sort: /並べ替|並び替|ソート|\bsort(?:ing)?\b/i,
  persist: /保存|永続化|再読み込み|\b(?:persist|save|reload)\b/i,
  undo: /取り消|取消|やり直|復元|\b(?:undo|redo|restore)\b/i,
  transfer: /インポート|エクスポート|書き出し|\b(?:import|export)\b/i
};
export function requestedOperations(request: string) {
  const requested = request
    .split(/[。！？、\n,;；]/)
    .filter(clause => !/(?:不要|禁止|しない|なし|使わず|省略|いらない)|\b(?:no|without|avoid|do not)\b/i.test(clause));
  return Object.entries(operations)
    .filter(([, pattern]) => requested.some(clause => pattern.test(clause)))
    .map(([action]) => action);
}

// The direct object matters. "Translate an app description" requests text,
// whereas "build a translation app" requests a working interface.
export function requestedProduct(text: string, has: (key: string) => boolean, purpose: string) {
  const named =
    has('mission.dev') ||
    has('mission.web') ||
    /管理(?:$|[。！？\s]|の(?:画面|案)|を(?:改善|開発|作成|実装))/.test(text) ||
    /サイト|ホームページ|ポートフォリオ|カウンター?|ルーレット|抽選器|換算機|割り勘|家計簿|ストップウォッチ|暗記カード|単語帳|フラッシュカード|カウントダウン|(?:登録|管理|入力|表示)する画面|\b(?:lp|apps?|tools?|portfolio|counter|flashcards?|tracker|manager|converter)\b/i.test(
      text
    );
  const doc =
    has('mission.document') ||
    /説明文|説明書|案内状|手順書|手引き|メール|企画案|企画を|紹介文|設計書|要件定義|ガイド|文案|草案|チェックリスト|原案|シナリオ|(?:提案|比較|一覧)表|文章|構成案|台本|スライド案|箇条書き|論文|見積書|契約書|履歴書|プレスリリース|コピー|告知|お知らせ|小説|短歌|俳句|作文|招待状|\b(?:letter|draft|email|proposal|specification|article|documentation|essay|manual|guide)\b/i.test(
      text
    );
  const writing =
    /仕組み|作り方|開発方法|開発手順|使い方|使い道|選び方|実装方法|使用方法|について|作る方法|する方法|導入方法|できること|に関する|の違い|とは[?。]|の説明|\b(?:how (?:to|can|do|does)|explain|what is)\b/i.test(
      text
    );
  // Require a construction verb to actually govern the product. Noun
  // compounds such as アプリ開発の見積書 do not satisfy that test.
  const product =
    /(?:アプリ(?:ケーション)?|サイト|ツール|システム|サービス|画面|ページ|ポートフォリオ|電卓|タイマー|計算機|ダッシュボード|割り勘|家計簿|カウンター?|ルーレット|チェックリスト|単語帳|管理|リスト|カード|lp)\s*(?:を|が|に|の)?(?:新規に?|一つ|1つ|ひとつ)?(?:構築|実装|開発|作成|作って|作る|作り|ほしい|欲しい|ください|試作|改善|修正|追加)(?!の|は|では|案|方法|手順|計画|例|支援|者|費|する(?:には|ため|方法)|ため)/i;
  const build =
    /\b(?:build|create|develop|make|implement|design|need|want)\b.{0,75}\b(?:app|application|website|tool|calculator|timer|dashboard|counter|flashcards?|tracker|manager|converter)\b/i;
  const proseObject =
    named &&
    /(?:の|用の|についての?)(?:要件(?:を(?:整理|明確|定義|書|まとめ|列挙)|定義)|仕様書|概要|作成手順|設計書|企画|開発計画|解説|紹介|操作方法|案内|アイデア|記事|説明|マニュアル|比較|レポート|レビュー|提案|作成方法)|\b(?:specification|article|plan|guide|report|proposal|instructions) (?:of|for|about|to|on)\b/i.test(
      text
    );
  const first = text.split(/[。\n]/, 1)[0];
  const writtenBrief =
    /(?:書|資料|文|記事|プラン|レポート|議事録|計画|提案|一覧|台本|手順)(?:を|の)?(?:作成|まとめ|書い|示し|立て|考え)/.test(
      first
    );
  const explicit = product.test(writtenBrief ? first : text) || build.test(writtenBrief ? first : text);
  const subjectOnly =
    doc ||
    purpose !== 'answer' ||
    /調査|リサーチ|分析|検索|調べ|検討|調整|考え|提案|評価して|研究|確認して|整理して|を(?:書い|挙げ|述べ|比較|列挙|紹介|推薦|選んで|教え)|\b(?:research|investigate|analy[sz]e|search|discuss|describe|write|list)\b/i.test(
      text
    );
  const file =
    /(?:ファイル|スクリプト|プログラム|スタイルシート|ソースコード|svg(?:画像|図)?|(?:python|bash|javascript|typescript|sql|html|yaml|toml|xml)(?:の)?(?:スクリプト|クエリ|ファイル)?)\s*(?:を|に|で|として)?(?:新規に?)?(?:出力|作成|実装|生成|作って|書い|書き出|作り|ください)(?!例|方法|の|手順)|\b(?:create|write|build|generate|make|implement)\b.{0,70}\b(?:script|program|source file|svg|html file|style sheet|stylesheet)\b/i.test(
      text
    );
  const requested =
    !writing &&
    !proseObject &&
    ((file &&
      !/サンプル|コード例|記述例|実行例|例を|例として|コード片|snippet|example|sample|どう|方法|手順|実行して|変換|翻訳|要約|解説|説明|レビュー/i.test(
        text
      )) ||
      (named && (explicit || (!subjectOnly && !writtenBrief))));
  const document =
    !requested &&
    (doc ||
      proseObject ||
      writing ||
      ['translate', 'rewrite', 'summary', 'code', 'extract', 'convert', 'review', 'compare', 'explain'].includes(
        purpose
      ));
  return {artifactRequested: requested, documentRequested: document};
}

export function requiresExternal(text: string) {
  const positive = text.replace(
    /(?:送信|共有|アップロード|公開|投稿|注文|予約|デプロイ)(?:を|は)?(?:行わず|不要|しない|せず|禁止)|\b(?:do not|don't|never|without)\s+(?:send|post|publish|deploy|upload)\w*/gi,
    ''
  );
  return /(?:送信|送付|メール|送って|送る|配信|投稿|公開|アップロード|デプロイ|発注|注文|購入|予約|振込|予約登録|(?:予定|会議)(?:を|の予定を)(?:設定|登録|追加)|カレンダー(?:に|へ)(?:登録|追加|記入)|メールを送)(?:(?:を)?(?:して|しろ|してください|せよ|願い|お願い)|ってください|ください|[。.!]|$)(?!もらう方法|みる方法)|(?:メール|メッセージ|ファイル).{0,22}送って|(?:^|[。.!]\s*|\b(?:please|and|then|can you|could you)\s+)(?:send|post|publish|deploy|upload|book|schedule|purchase|buy|submit)\b/i.test(
    positive
  );
}

// Only hold work for a missing dependency. Open questions, creative briefs
// and short topic names do not require a form or a separate task type.
export function missingInput(mission: string, attachments: Attachment[], webSearch: boolean) {
  const {instruction, source} = missionParts(mission);
  if (source && !/添付(?:した|の|ファイル|画像|資料)|attached/i.test(instruction)) return;
  if (
    /する(?:には|方法|手順)|やり方|の仕方|方法を教えて|どうすれば|\bhow (?:can|do|to)\b/i.test(instruction) &&
    !/添付(?:の|した|ファイルを)|attached/i.test(instruction)
  )
    return;
  const image =
    /(?:添付(?:した|の)?|この|以下の|次の)?(?:画像|写真|スクリーンショット|図)(?:の(?:中|内容|文字)|から|を(?:読|分析|説明|解析|見|もとに|基に))|\b(?:this|the attached) (?:image|picture|screenshot)\b/i.test(
      instruction
    );
  if (image && !attachments.some(f => f.kind === 'image')) return '対象の画像を添付してください。';
  if (attachments.length) return;
  const needsFile =
    /添付(?:した|ファイル|の|資料|データ|画像|文書|PDF|CSV|を)|\battached (?:file|image|document|pdf|csv)\b/i.test(
      instruction
    ) && !/添付(?:の仕方|する方法|できる|機能)|添付ファイル(?:とは|を扱う|を管理)/.test(instruction);
  const needsText =
    /(?:次の|以下の?|こちらの|下記の?|この)(?:本文|文(?:章)?|記事|レポート|内容|コード|メモ|[ \t]*(?:csv|tsv|jsonl?|pdf|コマンド|スクリプト)|原稿|原文|メール|資料|テキスト|データ|表|ファイル|ログ|議事録)(?:の|を|から|に|について)|\b(?:the following|this (?:text|code|article|file|document))\b/i.test(
      instruction
    );
  const unspecified =
    /^(?:(?:調査と比較|要約|分析|比較|翻訳|推敲|校正|英訳|和訳|添削|抽出|レビュー|集計)(?:を)?(?:して|する)?(?:ください|下さい)?|(?:please )?(?:translate|summarize|rewrite|proofread|review|analyze)(?: this)?)[。.?!: ]*$/i.test(
      instruction
    );
  const missingTable =
    /\b(csv|tsv|jsonl?)\b.{0,12}(?:を|から|to|into).{0,12}\b(csv|tsv|jsonl?)\b.{0,12}(?:変換|$)/i.test(instruction) &&
    !/アプリ|コード|方法|手順|作り方|ツール|関数|スクリプト|プログラム|\b(?:how|code|script|app|function)\b/i.test(
      instruction
    );
  if (needsFile || needsText || missingTable || unspecified)
    return '対象の文章や資料が必要です。命題の後に改行して本文を入力するか、ファイルを添付してください。';
  if (!webSearch && /最新.{0,20}(?:調査|調べ)/.test(instruction))
    return '最新情報の確認には資料の添付か Web 検索の指定が必要です。';
  return undefined;
}
// Explicit language requirements come from the instruction, independently
// of what an author says is implemented. A quoted document cannot grant work.
export function requiredLanguages(instruction: string) {
  const text = instruction.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
  if (
    /(?:日[/・ -]?英|英語|多言語)(?:対応|表示|化)?(?:は|が)?(?:不要|なし|禁止)|日本語(?:のみ|だけ)|japanese only/.test(
      text
    )
  )
    return [];
  const paired =
    /(?:日[/・ -]?英|英[/・ -]?日) *(?:の?両言語|二言語|2言語|バイリンガル|対応|版|併記|切替|切り替|表記|表示|で|両方)|\b(?:ja *[\/,+-] *en|en *[\/,+-] *ja)\b/;
  const names =
    /日本語 *(?:と|・|、|,|\/|&|や|及び|および|または|⇔|↔) *英語|英語 *(?:と|・|、|,|\/|&|や|及び|および|または|⇔|↔) *日本語/;
  const english = /\b(?:japanese *(?:and|or|\/|&|\+|,) *english|english *(?:and|or|\/|&|\+|,) *japanese)\b/;
  if (paired.test(text) || names.test(text) || english.test(text)) return ['ja', 'en'];
  return [];
}
