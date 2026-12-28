import type {DatabaseSync} from 'node:sqlite';
import {agentJournal, journalSummary} from '../agents/agent-journal.ts';
import {officerReserve} from '../agents/officers.ts';
import type {
  Answer,
  Artifacts,
  Fact,
  LanguageResponse,
  Question,
  QuestionContext,
  QuestionView,
  Reply,
  ResponseRecord
} from '../contracts/index.ts';
import {languageJob, line} from '../models/language.ts';
import {readJson} from '../persistence/sqlite.ts';
import {clean} from '../planning/attachments.ts';
import {consult, ledger} from '../runtime/consultations.ts';
import type {Runtime} from '../runtime/runtime.ts';
import {addressQuestion, recipients} from '../shared/mentions.ts';
import {money as amount, percent, ratingRows} from '../shared/metrics.ts';
import {roleLabel} from '../shared/roles.ts';
import {
  askAgent,
  askFleet,
  askManager,
  askObserver,
  budgetReason,
  coordinationQuestion,
  decisionQuestion,
  fleetProgress,
  mentionedMembers,
  normalizeQuestion,
  topics,
  unique
} from './interviews.ts';
import {briefFor} from './report-content.ts';
import {exportSnapshot} from './report-files.ts';

type ConsultOfficer = (context: QuestionContext, question: string) => Reply | undefined;

function contextAt(db: DatabaseSync, id: string, at?: number): QuestionContext {
  if (at === undefined || !Number.isSafeInteger(at) || at < 1) throw Error('質問する時点を確認してください。');
  const snapshot = exportSnapshot(db, id, at, {activity: false});
  if (!snapshot) throw Object.assign(Error('指定した時点のレポートがありません。'), {status: 404});
  return {...snapshot, journal: agentJournal(db, snapshot.report)};
}

function tableAnswer({rows, columns, tables}: NonNullable<Answer['table']>, q: string) {
  if (/予算|コスト|トークン|推論費|モデル|エージェント|検査|テスト|web検索/.test(q)) return;
  const groupName = (row: string[]) => row[0].slice(row[0].indexOf('=') + 1);
  const groups = rows.filter(row => row[0].includes('='));
  // A query about "東京" must not also select "東".
  const mentioned = (names: string[]) => {
    let remaining = q;
    return unique(names)
      .toSorted((a, b) => b.length - a.length)
      .filter(name => {
        const term = normalizeQuestion(name);
        if (!term || !remaining.includes(term)) return false;
        remaining = remaining.replaceAll(term, ' ');
        return true;
      });
  };
  const keys = mentioned(groups.map(groupName));
  const match = groups.filter(row => keys.includes(groupName(row)));
  const fields = mentioned(rows.map(row => row[1]));
  const select = (items: string[][]) => (fields.length ? items.filter(v => fields.includes(v[1])) : items);
  const describe = (row: string[]) => row.map((v, i) => columns[i] + ' ' + v).join('、') + ' です。';
  const extremes = /最も|一番|最上位|トップ|最多|最少|最大の|最小の/;
  if (extremes.test(q) && groups.length && tables === 1) {
    const index = /平均/.test(q) ? 4 : /件数/.test(q) ? 2 : 3;
    const series = select(match.length ? match : groups).filter(row => row[index] !== '—');
    if (unique(series.map(r => r[1])).length !== 1 || series.length < 2) return;
    const compare = /小さ|安い|低い|最少|最小|少な/.test(q) ? Math.min : Math.max;
    const best = compare(...series.map(v => Number(v[index])));
    const leaders = series.filter(row => Number(row[index]) === best);
    return (
      leaders.map(groupName).join('、') +
      ' です。「' +
      series[0][1] +
      '」の' +
      columns[index] +
      'は ' +
      best +
      ' です。'
    );
  }
  if (!match.length && !/合計|平均|最大|最小|件数|何件|集計|全体/.test(q) && !fields.length) return;
  // Never pass a grand total off as an answer for an unknown subgroup.
  if (
    !match.length &&
    groups.length &&
    !/全体|全店|総計|全て|すべて/.test(q) &&
    /.+の/.test(q) &&
    !fields.some(name => q.startsWith(normalizeQuestion(name) + 'の'))
  )
    return;
  const selected = select(match.length ? match : rows.filter(row => !row[0].includes('=')));
  if (selected.length && selected.length <= 8) return selected.map(describe).join('\n');
  return undefined;
}

// Search only public, finalized report sections. An answer quotes a whole
// matching fact or row and never follows a URL supplied in a question.
function relevantPassage(files: Artifacts, q: string) {
  const answer: Answer | undefined =
    typeof files['answer.json'] === 'string' ? JSON.parse(files['answer.json']) : undefined;
  if (!answer) return;
  if (answer.downloads) {
    const section = (topic: string) => answer.sections.find(s => s.topic === topic)?.body;
    if (/追加候補|探索範囲|候補を増や/.test(q) && section('optimization'))
      return [section('search'), section('optimization')].filter(Boolean).join('\n');
    if (/次点|上位候補|判定.*(?:分かれ|違い)/.test(q) && section('disagreement')) return section('disagreement');
    if (/境界|しきい値に近|閾値に近|判定値に近/.test(q) && section('boundary')) return section('boundary');
    if (/自己改善|探索の結果|探索.*終了|別案|判定値.*変更/.test(q) && section('optimization'))
      return section('optimization');
    if (/提案|次の一手|次に何|次の行動/.test(q)) return section('recommendation');
    if (/技術.*所見|技術.*注意/.test(q)) return section('Q1');
    if (/利用者.*(?:注意|所見)/.test(q)) return section('U1');
    if (/目標|達成|未達|到達/.test(q) && section('objective')) return section('objective');
    if (/手法|どの方法|ツール/.test(q) && section('methods')) return section('methods');
    if (/出典|配布元|データの入手|データの取得|情報源/.test(q)) return section('source');
    if (/ファイル|csv|保存場所|ダウンロード/.test(q))
      return section('files') ?? answer.downloads.map(d => d.label + '　' + d.file).join('\n');
    if (/予測用|正解がない|提出|ランキング|外部スコア|テストデータ|予測結果|何人|何件.*予測|予測.*何件/.test(q))
      return section('prediction');
    if (/シード|閾値|しきい値|過学習|リーク|分割方法|検証方法/.test(q)) return section('method');
    if (/追加候補|探索範囲|正則化|候補を増や/.test(q) && section('search')) return section('search');
    if (/ばらつき|安定性|分割ごと/.test(q) && section('stability')) return section('stability');
    if (/誤判定|誤検出|見逃し|開発.*(?:偽陽性|偽陰性)/.test(q) && !/最終評価/.test(q) && section('mistakes'))
      return section('mistakes');
    if (/欠損率|空欄.*(?:割合|偏り)/.test(q) && section('missing')) return section('missing');
    if (/頻出.*割合|語.*集中/.test(q) && section('concentration')) return section('concentration');
    if (/空白|改行/.test(q) && section('spacing')) return section('spacing');
    if (/性能|正解率|精度|適合率|再現率|f1|混同行列|偽陽性|偽陰性|accuracy/.test(q) && section('evaluation'))
      return answer.summary + '\n' + section('evaluation');
    if (/モデル|候補|交差検証|選択|選ん|採用/.test(q) && !/llm|gpt|エージェント|推論量/.test(q) && section('selection'))
      return answer.summary + '\n' + section('selection');
    const matching = answer.sections.find(
      s =>
        (s.heading.includes('計測') && /文字数|何文字|行数|何行/.test(q)) ||
        (s.heading.includes('頻度') && /頻出|頻度|最も多|単語/.test(q)) ||
        (s.heading.includes('品質') && /空欄|欠損|種類数/.test(q))
    );
    return matching?.body;
  }
  if (answer.file && /保存形式|ファイル名|拡張子|出力形式/.test(q)) return '保存ファイルは ' + answer.file + ' です。';
  if (answer.preview && /何行|何列|行数|列数|全体で何件/.test(q))
    return '変換結果は ' + answer.preview.count + ' 行、' + answer.preview.columns.length + ' 列です。';
  if (answer.table) {
    const fact = tableAnswer(answer.table, q);
    if (fact || /合計|平均|最も|一番|いくら/.test(q)) return fact;
  }
  const section = answer.sections.find(s => {
    const heading = s.heading.replace(/^(?:\d+\.|第\d+節)\s+/, '');
    return heading && q.includes(normalizeQuestion(heading));
  });
  if (section) return section.heading + '　' + section.body;
  const terms = q
    .split(/は|が|を|に|で|の|と|について|何|[?？、。]/)
    .filter(w => w.length >= 3 && !/ください|教えて|知りたい|ありますか/.test(w));
  const matches = answer.sections.filter(s => terms.some(t => normalizeQuestion(s.body).includes(t)));
  if (matches.length === 1) return matches[0].heading + '　' + matches[0].body;
  return undefined;
}

function fromReport({report: r, files, journal}: QuestionContext, q: string): Reply | undefined {
  if (coordinationQuestion(q) || budgetReason(q)) return;
  const {manager: m, observer: o} = r;
  const b = briefFor(r);
  const fact = (answer: string, section: string) => ({role: 'Reporter', answer, section, sources: [r.seq]});
  if (m.joinPolicy && /途中参加|増員/.test(q)) return fact(m.joinPolicy, 'Manager の報告');
  const named = mentionedMembers(q, journal.members);
  const webTotal = /web検索|外部検索|調査.*(?:行|実施|何回)|検索.*何回|出典.*(?:いくつ|何件)/.test(q);
  if (named.length && !(webTotal && named.every(m => m.role === 'Researcher') && !/researcher-\d/.test(q))) return;
  const specific =
    /どのモデル|内訳|担当別|個体別|エージェント別|最も|一番|なぜ|理由|どの担当|どのエージェント|何を検査|何をテスト|確認項目|具体的|初回|反復\d|\d回目|履歴|詳細|モデル名|誰が/.test(
      q
    );
  if (decisionQuestion(q)) {
    const row = o.byApi?.decisions;
    if (!row || specific || /モデル|判定結果|重点|拒否|見送|未精算|変更|失敗/.test(q)) return;
    return fact(
      (r.live ? 'System 1 の Decisions API で精算した判定は ' : 'Decisions API の模擬判定は ') +
        row.count +
        ' 回、' +
        row.input +
        ' 入力トークン、' +
        (r.live ? '推計費用は ' : '合成費用は ') +
        amount(row.cost) +
        ' です。' +
        (r.live ? '' : '外部への送信はありません。'),
      '費用と残予算'
    );
  }
  const passage = relevantPassage(files, q);
  if (passage && r.retained)
    return {
      role: 'Reporter',
      section: '直前の合格版',
      answer: r.retained.text + '\n' + passage,
      sources: [r.retained.source, r.seq]
    };
  if (passage) return fact(passage, '回答');
  if (
    b.comparison &&
    files['mobile-before.png'] &&
    files['mobile.png'] &&
    /画面|スマホ|キャプチャ|画像/.test(q) &&
    /違い|比較|変わ|変え|見比|改善前/.test(q)
  )
    return fact(
      '反復 ' +
        b.comparison.iteration +
        ' と反復 ' +
        r.iteration +
        ' の画面を幅390pxで比較しています。' +
        b.comparison.description,
      'スマホ画面の改善前と改善後'
    );
  if (b.ratings?.length && /丸印|丸い印|目盛|基準線|縦線|点数のグラフ|評価のグラフ/.test(q)) {
    const rows = ratingRows(r);
    const marker = rows.some(row => row.before != null && row.before !== row.score) ? '丸印は改善前の点数です。' : '';
    return fact(
      '横棒は現在の点数です。' +
        marker +
        '縦線は改善の基準の ' +
        rows[0].threshold +
        ' 点を示します。点数が高いほど迷いが少ないと推定します。実際の利用者への調査結果ではありません。',
      '検査と改善の結果'
    );
  }
  if (r.metrics?.tests?.length && /(?:検査|合格|試験).*グラフ|反復ごとの合格|検査.*推移/.test(q))
    return fact(
      '固定検査と利用者視点の合計です。緑色は合格、橙色は未達です。\n' +
        r.metrics.tests
          .map(
            t =>
              '反復 ' +
              t.iteration +
              '　' +
              t.passed +
              '/' +
              t.total +
              ' 件に合格しました。' +
              (t.reverted ? 'この版は見送りました。' : '')
          )
          .join('\n'),
      '検査と改善の結果'
    );
  if (
    b.ratings?.length &&
    /ファジー|fuzzy|使いやす|押しやす|読みやす|迷いやす|点数|何点|採点/.test(q) &&
    !/初回|反復\d|\d回目|履歴/.test(q)
  ) {
    const rows = ratingRows(r);
    const target = r.observer.improvementTarget;
    return fact(
      '模擬評価の目安です。' +
        rows[0].threshold +
        ' 点未満を優先します。' +
        (target !== undefined && target > rows[0].threshold
          ? '予算に余裕があれば、' + target + ' 点未満も改善候補にします。'
          : '') +
        '\n' +
        rows
          .map(
            row =>
              row.aspect +
              '　' +
              (row.before != null && row.before !== row.score ? row.before + ' 点から ' : '') +
              row.score +
              ' 点。' +
              row.evidence
          )
          .join('\n'),
      '評価の根拠と対応'
    );
  }
  if (/役割別|役割ごと/.test(q) && /費用|支出|コスト|予算/.test(q) && r.metrics?.roles?.length)
    return fact(
      r.metrics.roles
        .toSorted((a, b) => b.cost - a.cost)
        .map(item => roleLabel(item.role) + '　' + amount(item.cost))
        .join('\n'),
      '役割別の費用'
    );
  if (webTotal && !specific) {
    if (r.research) {
      const {calls, simulated, citations, pending} = r.research;
      return fact(
        'この時点までに確認した外部 Web 検索は ' +
          calls +
          ' 回、出典は ' +
          citations +
          ' 件です。' +
          (simulated ? '模擬調査は ' + simulated + ' 件で、外部へのアクセスはありません。' : '') +
          (pending ? '結果未確認の呼び出しが ' + pending + ' 件あります。' : ''),
        'ご利用時の注意点'
      );
    }
    if (m.searches === 0 && r.rev === 1) return fact('この版では Web 調査を計画していません。', 'Manager の報告');
    if (!r.live) return fact('モックのため外部の Web 検索は行っていません。', 'ご利用時の注意点');
  }
  if (/出典|引用|参照先|情報源|ソース|url/.test(q) && r.status === 'completed') {
    const links = [];
    for (const {name} of m.researchFiles ?? []) {
      if (!files[name]) continue;
      for (const c of JSON.parse(String(files[name])).citations ?? [])
        if (/^https?:\/\//.test(c.url)) links.push(c.url);
    }
    if (links.length) return fact(unique(links).slice(0, 8).join('\n'), '調査結果と出典');
    if (m.searches && !r.live) return fact('模擬調査のため引用できる外部資料はありません。', '模擬調査の範囲');
  }
  if (specific || /積極|使い切|介入|なぜ|モデル|gpt-|effort|推論量|見送|予約の根拠/.test(q)) return;
  if (/費用|残額|いくら(?:使|かか|掛)|残り.*(?:金|予算)|料金|コスト|予算|使用額|課金|支出|cost|budget/.test(q)) {
    const prefix = r.local
      ? 'この端末で計算しました。外部モデルは呼び出していません。'
      : r.live
        ? '費用は推計です。'
        : 'モックの合成値です。';
    if (o.improvements?.length && /改善|追加評価|追加費用/.test(q)) {
      const extra = o.improvements.reduce((n, step) => n + step.cost, 0);
      return fact(
        prefix +
          '合格後の追加評価と改善に計 ' +
          amount(extra) +
          ' を使いました。\n' +
          o.improvements
            .map(item => '反復 ' + item.iteration + '　' + amount(item.cost) + '　' + item.outcome)
            .join('\n'),
        '検査と改善の結果'
      );
    }
    return fact(
      prefix +
        '予算 ' +
        amount(o.budget) +
        ' のうち、使用済み ' +
        amount(o.spent) +
        (o.budget ? '(' + percent(o.spent, o.budget) + ')' : '') +
        '、予約中 ' +
        amount(o.reserved) +
        (o.questionCost ? '、質問費と質問の予約 ' + amount(o.questionCost) : '') +
        '、残額 ' +
        amount(o.remaining) +
        ' です。',
      '費用と残予算'
    );
  }
  if (/何人|人数|何個体|何名|参加数/.test(q))
    return fact('作業を担当した個体は ' + m.participants + ' 個体です。', 'Manager の報告');
  if (/何を直|どう直|どこを直|修正|改善|差し戻/.test(q) && (r.repairs?.length || o.improvements?.length))
    return fact(
      [...(r.repairs ?? []).map(e => e.text), ...(o.improvements ?? []).map(e => e.proposal.reason + e.outcome)].join(
        '\n'
      ),
      '検査と改善の結果'
    );
  if (/検査結果|テスト結果|合格|何件.*(?:検査|試験|テスト)|試験結果|成功率|検証結果|失敗.*件/.test(q))
    return fact(o.answer, '確認結果');
  if (/未完了|残作業|残って/.test(q))
    return fact(
      m.remaining.length
        ? '未完了の作業は ' + m.remaining.join('、') + ' です。'
        : m.total
          ? 'この時点で未完了の作業はありません。'
          : '作業を委譲する前です。',
      'Manager の報告'
    );
  if (/次に|次の|このあと|次は|次に何|next/.test(q)) return fact(r.next, '次の操作');
  if (/使い方|起動|使うには|操作手順|どう使|使い始め|どうやって|登録方法/.test(q) && b?.steps.length)
    return fact(b.steps.join('\n'), '使い始めるには');
  if (/注意|制限|制約|保存先|どこに保存|同期|共有|確認が必要/.test(q) && b?.notes.length)
    return fact([...r.doubts, ...b.notes].join('\n'), 'ご利用時の注意点');
  if (/成果物|何を作|何ができ|作成したもの/.test(q) && m.outputs.length)
    return fact(b.goal + ' 成果物は ' + m.outputs.join('、') + ' です。', 'ご依頼の要約');
  if (/進捗|進み|状況|完了|要約|まとめて|結論|結果は|概要|何が分か|何がわか/.test(q))
    return fact([r.summary, r.next].join('\n'), '要約');
  return undefined;
}

export function questionView(db: DatabaseSync, id: string, at: number): QuestionView {
  const {journal, report} = contextAt(db, id, at);
  const records = db
    .prepare('SELECT data FROM questions WHERE run=? AND seq<=? ORDER BY id DESC LIMIT 100')
    .all(id, report.seq)
    .reverse()
    .map(row => readJson<ResponseRecord>(row.data));
  return {
    seq: report.seq,
    members: journal.members.map(journalSummary),
    officers: journal.officers,
    records,
    account: ledger(db, 'question:' + id)
  };
}

function prepareQuestion(db: DatabaseSync, id: string, {at, question, target, latest}: Question, fallback = 'fleet') {
  if (
    typeof question !== 'string' ||
    !question.trim() ||
    question.length > 560 ||
    /[\u0000-\u0008\u000b-\u001f]/.test(question)
  )
    throw Error('質問は1～500文字で入力してください。');
  const context = contextAt(db, id, latest === true ? Number.MAX_SAFE_INTEGER : at);
  const {
    report,
    journal: {members}
  } = context;
  const options = recipients(members, context.journal.officers);
  const addressed = addressQuestion(question, options, target === undefined ? fallback : target);
  if (target !== undefined && target !== 'fleet' && addressed.target !== target)
    throw Error('質問先とメンションが一致しません。');
  ({target, question} = addressed);
  if (!question || question.length > 500) throw Error('質問は1～500文字で入力してください。');
  const member = members.find(m => 'agent:' + m.id === target);
  const fleet = target === 'fleet';
  if (!options.some(o => o.target === target)) throw Error('この時点の質問先を選んでください。');
  question = clean(question.trim());
  const q = normalizeQuestion(question);
  // Never replace a named instance that did not participate with the
  // entire fleet, even when the report includes totals for the same topic.
  const missing = q.match(/(?:researcher|user-reviewer)-\d+/g)?.find(id => !members.some(m => m.id === id));
  const progress = fleet ? fleetProgress(context, q) : [];
  const direct =
    (fleet || target === 'Reporter') && !missing
      ? (askFleet(context, q, progress) ?? fromReport(context, q))
      : undefined;
  const consulted: string[] = [],
    responses: Reply[] = [];
  const consult = (role: string, fn: ConsultOfficer) => {
    consulted.push(role);
    const response = fn(context, q);
    if (response) responses.push(response);
  };
  if (missing && !member) {
    if (fleet || target === 'Reporter') consulted.push('Manager');
    responses.push({
      role: 'Manager',
      answer: 'この時点で ' + missing + ' の参加記録はありません。',
      sources: [report.seq]
    });
  } else if (direct) responses.push(direct);
  else if (member) {
    const response = askAgent(member, q);
    if (response) responses.push(response);
  } else if (target === 'Manager') consult('Manager', askManager);
  else if (target === 'Observer') consult('Observer', askObserver);
  else if (target === 'Router' || target === 'Verifier') {
    const entry = context.journal.officers[target].findLast(
      e => e.rev === report.rev && ['role_opinion', 'role_skipped'].includes(e.type)
    );
    if (entry) responses.push({role: target, answer: entry.text, sources: [entry.seq]});
  } else {
    const {manager, observer} = topics(q);
    const named = mentionedMembers(q, members).length > 0;
    if (named && observer && !/モデル|推論量|effort/.test(q)) consult('Observer', askObserver);
    else {
      if (manager || named) consult('Manager', askManager);
      if (observer) consult('Observer', askObserver);
    }
    if (!responses.length) {
      if (!consulted.includes('Manager')) consult('Manager', askManager);
      if (!consulted.includes('Observer')) consult('Observer', askObserver);
    }
  }
  const known = responses.length > 0;
  const answer = known
    ? responses
        .map(r => (responses.length > 1 ? roleLabel(r.role ?? 'Reporter') + '　' + r.answer : r.answer))
        .join('\n\n')
    : 'この時点の記録からは回答できません。確認できる根拠がありません。';
  const record: ResponseRecord = {
    seq: report.seq,
    rev: report.rev,
    target,
    question,
    known,
    answer: clean(answer),
    consulted,
    ...(fleet ? {participants: progress.map(p => p.id)} : {}),
    section: direct?.section,
    sources: unique(responses.flatMap(r => r.sources)).filter(n => n <= report.seq)
  };
  return {context, member, record, missing, progress};
}

// The original execution and each Reporter checkpoint remain immutable.
function saveQuestion(db: DatabaseSync, id: string, record: ResponseRecord) {
  db.prepare('INSERT INTO questions(run,seq,data) VALUES(?,?,?)').run(id, record.seq, JSON.stringify(record));
  return record;
}

export function askReport(db: DatabaseSync, id: string, input: Question) {
  return saveQuestion(db, id, prepareQuestion(db, id, input, 'Reporter').record);
}

// A named agent can cite only its own history. The Reporter receives the
// selected checkpoint and only the interviews that the question required.
function evidenceFor({record, context, member, progress}: ReturnType<typeof prepareQuestion>) {
  const {journal, report} = context;
  const facts: Fact[] = [];
  const add = (event: number, text?: string, max = 220) => {
    if (text && event <= record.seq) facts.push({event, text: line(text, max)});
  };
  // A summary from several events becomes knowable at the last of them.
  // Keep its full provenance if the generated answer cites that summary.
  if (record.known && record.sources.length) {
    const last = Math.max(...record.sources);
    facts.push({
      event: last,
      text: line(record.answer, 1300),
      ...(record.sources.length > 1 ? {sources: record.sources} : {})
    });
  }
  const fleet = record.target === 'fleet';
  if (fleet || record.target === 'Reporter') {
    add(report.seq, report.summary);
    add(report.seq, report.next);
    add(report.seq, report.opinions?.find(o => o.role === 'Reporter')?.note);
  }
  if (fleet)
    for (const section of [report.manager, report.observer]) {
      if (!record.consulted.includes(section.role)) add(report.seq, section.answer, 360);
    }
  // One synthesis, without dispatching a paid question to every agent.
  // Keep each participant's evidence attributable to its own instance.
  if (fleet)
    for (const {id, text, sources, reply} of progress) {
      const m = journal.members.find(m => m.id === id);
      facts.push({instance: id, event: report.seq, text: line(text, 300), sources});
      if (reply?.sources.length) {
        facts.push({
          instance: id,
          event: Math.max(...reply.sources),
          sources: reply.sources,
          text: line(reply.answer, 320)
        });
        continue;
      }
      const last = m?.entries.findLast(
        e =>
          e.rev === report.rev &&
          ['result', 'review', 'assessment', 'verification', 'invalid', 'start'].includes(e.type)
      );
      if (last) facts.push({instance: id, event: last.seq, text: line(last.text, 240)});
    }
  const roles = member ? [] : fleet || record.target === 'Reporter' ? record.consulted : [record.target];
  for (const role of roles)
    add(
      report.seq,
      role === 'Manager' ? report.manager.answer : role === 'Observer' ? report.observer.answer : undefined,
      360
    );
  const entries = member ? member.entries : roles.flatMap(role => journal.officers[role] ?? []);
  for (const entry of entries.filter(e => record.sources.includes(e.seq)).slice(-5)) add(entry.seq, entry.text);
  for (const entry of entries.slice(-10)) if (!record.sources.includes(entry.seq)) add(entry.seq, entry.text);
  return {question: record.question, target: record.target, consulted: record.consulted, facts};
}

function verifyAnswer(data: LanguageResponse, evidence: ReturnType<typeof evidenceFor>) {
  if (typeof data.answer !== 'string' || !Array.isArray(data.sources) || data.known !== true)
    throw Error('回答の根拠を確認できません。');
  const answer = line(data.answer, 1100),
    sources = unique(data.sources);
  const cited = evidence.facts.filter(f => sources.includes(f.event));
  const text = cited.map(f => f.text).join('\n');
  const numbers = (s: string) => s.normalize('NFKC').match(/\d+(?:\.\d+)?/g) ?? [];
  const allowed = new Set(numbers(text));
  if (
    !answer ||
    !sources.length ||
    sources.some(n => !cited.some(f => f.event === n)) ||
    numbers(answer).some(n => !allowed.has(n)) ||
    (answer.match(/https?:\/\/[^\s。、\uFF09]+/gi) ?? []).some(url => !text.includes(url))
  )
    throw Error('回答の根拠を確認できません。');
  return {answer, known: true, sources: unique([...sources, ...cited.flatMap(f => f.sources ?? [])])};
}

export async function answerWithLanguage(runtime: Runtime, id: string, input: Question): Promise<ResponseRecord> {
  const {db, provider} = runtime;
  const prepared = prepareQuestion(db, id, input);
  const {record, member, missing} = prepared;
  const saveLocal = (reason?: string) => saveQuestion(db, id, {...record, method: 'record', reason});
  if (missing) return saveLocal();
  const state = runtime.active.get(id) ?? runtime.state(id),
    {plan} = state;
  if (!plan.catalog.live || !provider?.complete || plan.catalog.source !== provider.catalog.source)
    return saveLocal('この実行で使えるモデルがないため、保存した記録を使いました。');
  const ongoing = ['running', 'pausing', 'paused'].includes(state.status);
  if (!ongoing && (!['completed', 'limit'].includes(state.status) || state.reserved))
    return saveLocal('中止または未精算の実行については、保存した記録から回答します。');
  const pending = ongoing ? plan.tasks.filter(t => !state.done.includes(t.id) && !state.inflight.includes(t.id)) : [];
  const protectedCost = ongoing
    ? pending.reduce((n, t) => n + (plan.budgetEstimate?.amounts[t.id] ?? t.cost), officerReserve(state))
    : 0;
  const scope = 'question:' + id,
    limit = plan.config.budget - state.cost - state.reserved - protectedCost;
  const account = ledger(db, scope);
  if (account.pending) throw Object.assign(Error('未精算の質問があるため、追加の送信は行いません。'), {status: 409});
  const context = evidenceFor(prepared);
  if (!context.facts.length) return saveLocal('この時点の記録を確認できません。');
  const fleet = record.target === 'fleet';
  const job = languageJob(provider.catalog, {
    task: 'QUESTION',
    role: fleet ? 'Reporter' : (member?.role ?? record.target),
    request: record.question,
    context,
    instance:
      member?.id ?? (record.target === 'Manager' ? plan.tasks.find(t => t.role === 'Manager')?.instance : undefined),
    limit: 1000,
    model: plan.config.model,
    preferred: member?.calls.findLast(c => c.api !== 'decisions')?.model,
    decisions: plan.config.decisions,
    available: limit - account.spent,
    instruction:
      (fleet
        ? 'フリート全体への質問です。各個体の記録と報告を照合し、利用者向けに一つの回答にまとめてください。予定、進行中、完了を区別します。'
        : '') +
      '質問に対して、選択された時点の facts の範囲内で具体的に回答してください。' +
      'sources に根拠となる event の整数を入れ、本文にはイベント番号を加えません。数値と出典は記録どおりにします。' +
      '根拠が足りない場合は known を false にしてください。新しい作業は行いません。',
    properties: {known: {type: 'boolean'}, answer: {type: 'string'}, sources: {type: 'array', items: {type: 'integer'}}}
  });
  if (!job) return saveLocal('残予算または利用できるモデルが不足するため、保存した記録を使いました。');
  const result = await consult(runtime, {
    scope,
    run: id,
    job,
    limit,
    requestId: input.requestId,
    kind: 'question',
    interpret: data => verifyAnswer(data, context)
  });
  const {assessment, ...inference} = result.bill;
  const saved = saveQuestion(db, id, {
    ...record,
    ...assessment,
    inference,
    method: assessment ? 'model' : 'record',
    reason: inference.fallback
  });
  return {...saved, account: ledger(db, scope)};
}
