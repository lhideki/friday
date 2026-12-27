import type {AgentRecord, CallRecord, QuestionContext, Reply} from '../contracts/index.ts';
import {concurrentGroups, coordination} from '../shared/coordination.ts';
import {money as amount, percent} from '../shared/metrics.ts';
import {roleLabel, roleName} from '../shared/roles.ts';
import {qualityRatings} from '../tools/verification/experience.ts';

export const normalizeQuestion = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
export const unique = <T>(values: T[]) => [...new Set(values.filter((v): v is NonNullable<T> => Boolean(v)))];
const references = (entries: {seq: number}[]) => unique(entries.map(e => e.seq)).slice(-10);
const modelName = (call: CallRecord) =>
  call.model + (call.api === 'decisions' ? '(Decisions API)' : call.effort ? '(effort ' + call.effort + ')' : '');
export const decisionQuestion = (q: string) =>
  /decisions?api|system1|判定(?:用)?(?:モデル|api)/.test(q) && !/system2|生成との比較/.test(q);
const models = (q: string) =>
  /モデル|llm|推論量|effort|gpt-|system[12]|decisions|model(?!analyst|trainer)|apiを使/.test(q);
const costs = (q: string) => /費用|料金|コスト|残額|予算|いくら(?:使|かか|掛)|支出|トークン|cost|budget|使用額/.test(q);
export const budgetReason = (q: string) =>
  costs(q) && /余|積極|消化|残し|残っ|使い切|使いき|未使用|止め|なぜ|理由/.test(q);
const usability = (q: string) => /ファジー|fuzzy|使いやす|迷いやす|押しやす|読みやす|追いやす|何点|点数|採点/.test(q);
const tests = (q: string) => /検査|検証|テスト|合格|試験|確認項目|未達|test|失敗|不具合|差し戻|修正|改善/.test(q);
const staffing = (q: string) =>
  /編成|担当|個体|エージェント|参加|役割|分担|誰|だれ|人数|何人|agent|割当|構成|strategy|戦略|なぜ|理由/.test(q);
const evidence = (q: string) => /出典|web検索|外部検索|何を検索|調査|調べ|参考資料|リサーチ|情報源|引用/.test(q);
export const coordinationQuestion = (q: string) =>
  /並列|同時(?:に|稼働|実行|処理|起動)|担当間の連携|相互に?通信|やり(?:と|取)り|引き渡し|parallel|concurren/.test(q);
export function topics(q: string) {
  if (coordinationQuestion(q)) return {manager: false, observer: true};
  if (decisionQuestion(q)) return {manager: true, observer: false};
  const manager =
    models(q) ||
    staffing(q) ||
    evidence(q) ||
    /作業|進捗|計画|成果|依存|実装|順番|所要時間|どのくらい|何分|何秒|ファイル|予定|未完|追加指示|完了/.test(q);
  const observer =
    tests(q) || costs(q) || usability(q) || /監査|判定|observer|観点|リスク|止め|停止|制約|課金|介入|中止/.test(q);
  return {manager, observer};
}

export function mentionedMembers(q: string, members: AgentRecord[]) {
  // These terms let users ask about an earlier screen. They never name or assign an agent.
  const aliases: Record<string, string[]> = {
    lead: ['リード', '責任者'],
    ui: ['画面担当'],
    data: ['動作担当', '保存担当'],
    writer: ['執筆担当'],
    predictor: ['Model Analyst'],
    profiler: ['Data Analyst'],
    trainer: ['Model Trainer'],
    reviewer: ['技術査読', '独立査読'],
    advisor: ['助言担当'],
    solo: ['総合担当'],
    'user-reviewer': ['ユーザー視点', 'ユーザ視点', '利用者視点', '利用者の視点', '利用者の観点', 'ユーザーレビュー']
  };
  // IDs are ASCII slugs. "data" must not match "dataset", and "reviewer"
  // must not match "user-reviewer-2" or "UserReviewer".
  const contains = (value: string) => {
    const name = normalizeQuestion(value);
    return /^[a-z0-9_-]+$/.test(name)
      ? new RegExp('(?:^|[^a-z0-9_-])' + name + '(?![a-z0-9_-])').test(q)
      : q.includes(name);
  };
  const named = members.filter(m => contains(m.id));
  if (named.length) return named;
  const assigned = members.filter(m => m.behavior && contains(m.behavior));
  if (assigned.length) return assigned;
  return members.filter(m => {
    const names = [
      m.id,
      m.label,
      m.role,
      roleName(m.role),
      ...m.roles,
      ...(m.aliases ?? []),
      ...(aliases[m.id.replace(/-\d+$/, '')] ?? [])
    ].map(normalizeQuestion);
    if (m.role === 'Reviewer' && q.includes('userreviewer')) return false;
    if (m.role === 'Manager' && q.includes('manager') && !q.includes('lead')) return false;
    return names.some(n => n.length > 1 && contains(n));
  });
}

// Use the same roster and remaining work as the selected checkpoint. A
// single agent can have both completed and pending tasks in that snapshot.
export function fleetProgress({journal: {members}, report}: QuestionContext, q: string) {
  const remaining = new Set(report.manager.remaining.map(task => task.split(' ')[0]));
  return members
    .filter(m => m.active)
    .map(m => {
      const tasks = m.tasks.filter(t => t.rev === report.rev);
      const sources = [report.seq];
      const rows = tasks.map(t => {
        const last = m.entries.findLast(
          e =>
            e.task === t.id &&
            e.rev === report.rev &&
            e.iteration === report.iteration &&
            ['start', 'result', 'invalid', 'repair', 'improvement'].includes(e.type)
        );
        sources.push(last?.seq ?? t.seq);
        const active = last?.type === 'start' && ['running', 'pausing'].includes(report.status);
        const status = !remaining.has(t.id)
          ? '完了'
          : active
            ? '実行中'
            : last?.type === 'invalid'
              ? '要修正'
              : '未完了';
        return t.id + ' ' + t.name + '(' + status + ')';
      });
      const name = m.label + '(@' + m.id + ')';
      return {id: m.id, name, text: name + '　' + rows.join('、'), sources: unique(sources), reply: askAgent(m, q)};
    });
}

export function askFleet(
  context: QuestionContext,
  q: string,
  progress: ReturnType<typeof fleetProgress>
): Reply | undefined {
  if (!progress.length || mentionedMembers(q, context.journal.members).length) return;
  const {report} = context;
  if (
    /進捗|作業状況|今.*(?:何を|何し|状況|動いて)|誰が何を|各担当.*(?:何を|状況)|それぞれ.*担当/.test(q) &&
    !/費用|予算|モデル|トークン|検査|理由/.test(q)
  )
    return {
      section: '個体別の進捗',
      sources: unique(progress.flatMap(p => p.sources)),
      answer: [report.manager.answer, ...progress.map(p => p.text), report.next].join('\n')
    };
  if (
    /各(?:担当|エージェント|個体|メンバー)|全員|それぞれ|一人ずつ|個体(?:別|ごと)|担当(?:別|ごと)/.test(q) &&
    progress.some(p => p.reply) &&
    !coordinationQuestion(q)
  )
    return {
      section: '個体別の記録',
      sources: unique(progress.flatMap(p => p.reply?.sources ?? [report.seq])),
      answer: progress
        .map(p => p.name + '　' + (p.reply?.answer ?? 'この時点では該当する記録がありません。'))
        .join('\n')
    };
  return undefined;
}

export function askAgent(member: AgentRecord, q: string) {
  const {entries, calls, tasks} = member;
  const assigned = tasks.filter(t => t.rev === tasks.at(-1)?.rev);
  const local = assigned.every(t => t.local);
  const find = (type: string) => entries.filter(e => e.type === type);
  const done = find('result');
  let answer, refs: number[] | undefined;
  if (/いつ.*(?:参加|加わ|開始)/.test(q)) {
    const joined = find('role_joined')[0] ?? find('assignment')[0];
    const started = find('start')[0];
    answer =
      '仕様 v' +
      joined.rev +
      ' の E' +
      joined.seq +
      ' で担当になりました。' +
      (started ? '作業開始は E' + started.seq + ' です。' : '作業開始の記録はまだありません。');
    refs = unique([joined.seq, started?.seq]);
  } else if (
    (/役割|role|名前|名称|何者|なぜ.*(?:参加|編成)|参加.*なぜ|定義.*参加/.test(q) && !costs(q)) ||
    (local && models(q) && !decisionQuestion(q) && !costs(q))
  ) {
    answer =
      '定義上の役割は ' +
      member.label +
      ' です。' +
      assigned
        .map(t => {
          const extra = unique([t.role, t.duty])
            .filter(r => r !== member.role)
            .map(roleLabel);
          return (
            t.id +
            '「' +
            t.name +
            '」' +
            (t.cap ? '(' + t.cap + ')' : '') +
            'を担当します。' +
            (extra.length ? '兼務は ' + extra.join('、') + ' です。' : '') +
            (t.local ? 'ローカル計算のため、LLM は呼び出しません。' : '')
          );
        })
        .join('');
    refs = references(assigned);
  } else if (/判定結果|判定内容|何を判定|重点確認|推論量.*(?:変更|理由)/.test(q)) {
    const decisions = entries.filter(e => ['decision', 'decision_skipped', 'effort_change'].includes(e.type));
    if (!decisions.length) return;
    answer = decisions.map(e => e.task + '　' + e.text).join('\n');
    refs = references(decisions);
  } else if (decisionQuestion(q)) {
    const usage = calls.filter(c => c.api === 'decisions');
    const skipped = find('decision_skipped');
    const planned = unique(tasks.map(t => t.decision));
    answer = usage.length
      ? decisionUsage(usage, member.live)
      : planned.length
        ? 'Decisions API の予定は ' + planned.join('、') + ' です。精算済みの判定はありません。'
        : 'この担当に Decisions API の割当はありません。';
    if (skipped.length) answer += skipped[0].text;
    refs = references(usage.length || skipped.length ? [...usage, ...skipped] : tasks);
  } else if (models(q)) {
    const names = unique(calls.map(modelName));
    const planned = unique(tasks.filter(t => !t.local).flatMap(t => [t.decision, t.model]));
    const reason = tasks.find(t => t.reason)?.reason;
    answer = names.length
      ? '使用記録は ' + names.join('、') + ' です。'
      : '使用実績は未確認です。予定は ' + planned.join('、') + ' です。';
    if (/なぜ|理由|選/.test(q) && reason) answer += reason;
    refs = references(calls.length ? calls : tasks);
  } else if (costs(q)) {
    const tokens = calls.reduce((n, c) => n + c.input + c.output, 0);
    answer =
      '精算済みの ' + calls.length + ' 回、合計 ' + tokens + ' トークンの推計費用は ' + amount(member.cost) + ' です。';
    refs = references(calls.length ? calls : tasks);
  } else if (usability(q) && find('fuzzy').length) {
    const ratings = find('fuzzy');
    answer = ratings.map(e => '反復 ' + e.iteration + '　' + e.text).join('\n');
    refs = references(ratings);
  } else {
    let selected = evidence(q)
      ? entries.filter(e => e.type === 'search' || (e.type === 'result' && /^R\d+$/.test(e.task ?? '')))
      : tests(q)
        ? entries.filter(e => ['repair', 'improvement', 'verification', 'review', 'invalid'].includes(e.type))
        : /意見|指摘|助言|所見|レビュー|評価|提案/.test(q)
          ? find('review')
          : /指示/.test(q)
            ? find('instruction')
            : /参加|増員/.test(q)
              ? find('role_joined')
              : /参照|依存|入力/.test(q)
                ? find('start')
                : done;
    if (
      !evidence(q) &&
      !tests(q) &&
      !/担当|仕事|役割|何を|作業|履歴|進捗|結果|内容|作った|成果|確認|意見|指摘|助言|所見|レビュー|評価|提案|指示|参加|増員|参照|依存|入力|構成|項目|何行|資料/.test(
        q
      )
    )
      return;
    if (!selected.length && /担当|仕事|役割|何を|作業|履歴|進捗/.test(q)) selected = find('assignment');
    if (selected.length) {
      selected = selected.slice(-5);
      answer = selected.map(e => '反復 ' + e.iteration + ' / ' + (e.task ?? '全体') + '　' + e.text).join('\n');
      refs = references(selected);
    }
  }
  if (answer && refs) return {role: member.role, instance: member.id, answer, sources: refs};
  return undefined;
}

function decisionUsage(calls: {model?: string | null; cost?: number}[], live?: boolean) {
  const cost = amount(calls.reduce((n, c) => n + (c.cost ?? 0), 0));
  return (
    'System 1 · Decisions API(' +
    unique(calls.map(c => c.model)).join('、') +
    ')' +
    (live
      ? 'の精算済みの判定は ' + calls.length + ' 回、推計費用は ' + cost + ' です。'
      : 'の模擬判定は ' + calls.length + ' 回、合成費用は ' + cost + ' です。外部への送信はありません。')
  );
}

// Both interviews are read-only. These functions can consult additional
// dated evidence, but cannot delegate new work or modify the active run.
export function askManager(context: QuestionContext, q: string): Reply | undefined {
  const {
    journal: {members, events, plan, definition},
    report
  } = context;
  const result = (answer: string, sources: (number | undefined)[] = [definition]) => ({
    role: 'Manager',
    answer,
    sources: unique(sources)
  });
  if (!plan) return;
  if (
    /編成.*(?:適切|妥当|判断|過不足)|(?:調査|researcher|増員|途中参加).*(?:提案|理由|なぜ)|なぜ.*(?:調査|researcher|増員|途中参加)/.test(
      q
    )
  ) {
    const research = /調査|researcher/.test(q);
    const assessment = events.findLast(
      e => e.type === 'fleet_assessment' && (research ? e.fit?.role === 'Researcher' : e.rev === report.rev)
    );
    if (assessment)
      return result('仕様 v' + assessment.rev + ' の ' + assessment.task + ' での判断です。' + assessment.text, [
        assessment.seq
      ]);
  }
  const mentioned = mentionedMembers(q, members);
  if (mentioned.length && !/なぜ.*(?:いない|なし|不参加)|参加しな/.test(q)) {
    const responses = mentioned.map(m => askAgent(m, q)).filter(r => r !== undefined);
    if (responses.length) {
      return result(
        responses.map(r => r.instance + '　' + r.answer).join('\n'),
        responses.flatMap(r => r.sources)
      );
    }
  }
  if (decisionQuestion(q)) {
    const calls = events.filter(e => e.api === 'decisions');
    const usage = calls.filter(e => e.type === 'usage');
    const denied = calls.filter(e => e.type === 'decision_skipped' && e.httpStatus);
    const pending = calls.filter(e => e.type === 'model_call').length - usage.length - denied.length;
    let summary = usage.length
      ? decisionUsage(usage, report.live)
      : report.local
        ? 'ローカル計算のため Decisions API は使っていません。'
        : '精算済みの Decisions API の判定はありません。';
    if (denied.length)
      summary +=
        '判定 API が HTTP ' +
        denied[0].httpStatus +
        ' を返したため、この実行では以後の同じモデルの判定を見送りました。';
    if (pending > 0) summary += '使用量が未確認の判定が ' + pending + ' 件あります。';
    if (usage.length) {
      const applied = usage.filter(e => e.assessment?.apply).length;
      summary += '判定を受けて重点確認を追加したのは ' + applied + ' 回です。';
    }
    return result(summary, calls.length ? references(calls) : [definition]);
  }
  if (/何を検索|何を調べ|調査内容|調査結果|調査の観点|項目.*設計|設計.*項目/.test(q)) {
    const target = /設計/.test(q) ? /^T1$/ : /^R\d+$/;
    const facts = members.flatMap(m =>
      m.entries.filter(e => e.type === 'result' && e.rev === report.rev && target.test(e.task ?? ''))
    );
    if (facts.length) return result(facts.map(e => e.text).join('\n'), references(facts));
  }
  if ((evidence(q) || q.includes('researcher')) && !models(q) && /調査|検索|researcher|リサーチ|参考資料/.test(q))
    return result(
      (plan.researchReason ?? '調査理由の記録はありません。') +
        ' この版の Web 調査の計画は ' +
        (plan.searches ?? 0) +
        ' 件です。' +
        (plan.searches
          ? '観点は ' +
            plan.tasks
              .filter(t => t.webSearch)
              .map(t => t.perspective)
              .join('、') +
            ' です。'
          : '')
    );
  if (models(q)) {
    const calls = members.flatMap(m => m.calls);
    if (!calls.length) return result('まだ精算済みのモデル利用記録はありません。');
    return result(
      members
        .filter(m => m.calls.length)
        .map(m => m.label + '(' + m.id + ')　' + unique(m.calls.map(modelName)).join('、'))
        .join('\n'),
      references(calls)
    );
  }
  if (/所要時間|何分|何秒|かかった時間|実行時間|時間がかか/.test(q)) {
    const last = events.at(-1);
    if (!last) return;
    return result('記録された稼働時間は ' + (last.ms / 1000).toFixed(2) + ' 秒です。', [last.seq]);
  }
  if (/途中参加|増員|後から|追加の.*担当|参加理由/.test(q)) {
    if (report.manager.joinPolicy) return result(report.manager.joinPolicy);
    const joins = events.filter(e => e.type === 'role_joined');
    return result(
      joins.length ? joins.map(e => e.text).join('\n') : 'この時点で途中参加した担当はいません。',
      joins.length ? references(joins) : [report.seq]
    );
  }
  if (/順番|依存|どのように進|どう進め|流れ/.test(q) && plan.tasks.length)
    return result(
      plan.tasks
        .map(t => t.id + ' ' + t.name + '　' + (t.deps.length ? t.deps.join('・') + ' の後です。' : '最初の作業です。'))
        .join('\n')
    );
  if (/追加指示|介入|指示/.test(q)) {
    const targets = events.filter(e => e.type === 'steer');
    return result(
      targets.length
        ? '指示を受けた対象は ' + unique(targets.map(e => e.target)).join('、') + ' です。'
        : 'この時点で追加指示の記録はありません。',
      targets.length ? references(targets) : [report.seq]
    );
  }
  if (/成果物|ファイル|作成したもの/.test(q)) {
    const records = events.filter(e => e.type === 'finish' && e.rev === report.rev);
    if (records.length)
      return result(
        '記録済みの出力は ' +
          unique(records.flatMap(e => e.files)).join('、') +
          ' です。' +
          (report.status !== 'completed' ? 'まだ確定していません。' : ''),
        references(records)
      );
  }
  if ((staffing(q) && !/なぜ|理由/.test(q)) || /編成|構成|strategy|戦略|階層|single|単一|単独/.test(q)) {
    const jobs = members
      .filter(m => m.active)
      .map(
        m =>
          m.label +
          '(' +
          m.id +
          ')　' +
          m.tasks
            .filter(t => t.rev === report.rev)
            .map(t => t.name)
            .join('、')
      );
    return result([plan.reason, ...jobs].join('\n'));
  }
  if (/進捗|残作業|未完|作業状況/.test(q))
    return result(report.manager.answer, [report.manager.progress ?? definition]);
  return undefined;
}

export function askObserver(context: QuestionContext, q: string): Reply | undefined {
  const {
    journal: {events, members},
    report
  } = context;
  const o = report.observer;
  const result = (answer: string, sources: (number | undefined)[]) => ({
    role: 'Observer',
    answer,
    sources: unique(sources)
  });
  if (coordinationQuestion(q)) {
    const {plan} = context.journal;
    const trace = coordination(plan, events);
    const lines = [
      plan.resolved === 'single'
        ? '単一構成では総合担当が順に処理します。'
        : plan.tasks.length
          ? '構成は ' + plan.resolved + ' です。'
          : '実行条件が整わないため、編成を保留しています。'
    ];
    const sources = [context.journal.definition];
    for (const [name, groups] of [
      ['生成 API', trace.batches],
      ['ローカル計算', trace.workers]
    ] as const) {
      if (!groups.length) continue;
      const best = concurrentGroups(groups).sort((a, b) => b.peak - a.peak || b.peakMs - a.peakMs)[0];
      lines.push(
        name +
          ' では最大 ' +
          best.peak +
          ' 個体が同時稼働しました。' +
          (best.peak > 1
            ? best.batches.map(n => 'E' + n).join('・') +
              ' の担当は ' +
              best.calls.map(c => c.instance).join('、') +
              ' で、最大同時数での重複は ' +
              best.peakMs +
              ' ms です。'
            : '')
      );
      sources.push(...unique(best.calls.flatMap(c => [c.seq, c.settled])));
    }
    if (trace.batches.length) lines.push('API の時間はこの端末で呼び出してから使用量を記録するまでです。');
    else lines.push('この時点で計測できる生成 API の呼び出しはありません。');
    const links = trace.links.filter(r => r.from !== r.to);
    lines.push('異なる担当間の成果物の参照は ' + links.length + ' 件です。');
    const inputs = trace.receipts.filter(r => r.from !== r.to);
    if (inputs.length) lines.push('生成モデルの入力に反映した担当間の引き渡しは ' + inputs.length + ' 件です。');
    const samples = (inputs.length ? inputs : links).slice(-3);
    for (const row of samples) {
      lines.push('E' + row.source + ' ' + row.from + ' → E' + row.recipient + ' ' + row.to);
      sources.push(row.source, row.recipient);
    }
    if (trace.issues.length) lines.push('未確認の参照や記録が ' + trace.issues.length + ' 件あります。');
    return result(lines.join('\n'), sources);
  }
  const named = mentionedMembers(q, members);
  if (named.length && (tests(q) || costs(q) || usability(q))) {
    const records = named.map(m => askAgent(m, q)).filter(r => r !== undefined);
    if (!records.length) return;
    return result(
      records.map(r => r.instance + '　' + r.answer).join('\n'),
      records.flatMap(r => r.sources)
    );
  }
  if (costs(q) || /課金|介入|上限/.test(q)) {
    if (/内訳|別|担当|個体|エージェント|誰|だれ|高い|一番|agent|使用額/.test(q)) {
      const ordered = members.filter(m => m.calls.length).toSorted((a, b) => b.cost - a.cost);
      if (ordered.length)
        return result(
          (report.live ? '精算済みの推計です。' : 'モックの合成値です。') +
            '\n' +
            ordered.map(m => m.label + '(' + m.id + ')　' + amount(m.cost)).join('\n'),
          ordered.map(m => m.calls.at(-1)?.seq)
        );
    }
    if (budgetReason(q) || /追加評価|査読|介入|見送/.test(q)) {
      const decisions = events.filter(e =>
        [
          'role_joined',
          'join_declined',
          'budget_intervention',
          'review_recheck',
          'quality_result',
          'quality_skipped'
        ].includes(e.type)
      );
      const extra = o.improvements ?? [];
      const start = events.findLast(e => e.rev === report.rev && e.type === 'start' && e.task === 'T2')?.seq ?? 0;
      const current = events.filter(e => e.rev === report.rev && e.seq > start);
      const trials = current.filter(e => e.type === 'experiment' && e.trial);
      const stop = current.findLast(e => e.type === 'experiment_stop');
      const summary =
        '上限 ' +
        amount(o.budget) +
        ' に対して ' +
        amount(o.spent) +
        (o.budget ? '(' + percent(o.spent, o.budget) + ')' : '') +
        ' を使用しました。' +
        (o.reserved ? '予約中は ' + amount(o.reserved) + ' です。' : '') +
        (o.questionCost ? '質問費と質問の予約は ' + amount(o.questionCost) + ' です。' : '') +
        '残額は ' +
        amount(o.remaining) +
        ' です。' +
        (trials.length ? '開発時の成績が ' + trials.filter(e => e.trial?.accepted).length + ' 回向上しました。' : '') +
        (o.experiment?.text ?? (stop ? trials.length + ' 案を検証しました。' + stop.text : '')) +
        (report.retained?.text ?? '') +
        (!report.retained && report.objective?.achieved === false ? '最終評価は目標未達です。' : '') +
        (extra.length
          ? '合格後の追加作業 ' +
            extra.length +
            ' 回に ' +
            amount(extra.reduce((sum, h) => sum + h.cost, 0)) +
            ' を使いました。'
          : '') +
        (report.local
          ? 'ローカル計算のため、外部モデルの使用料はありません。'
          : (o.qualityStop ??
            (report.retained
              ? o.reserved
                ? '未精算のため自動再送を保留しました。'
                : ''
              : o.verdict === 'complete'
                ? '完了条件を満たし、追加実行できる改善候補がなくなったため終了しました。'
                : 'この時点の記録を確認しました。')));
      return result(
        [summary, ...decisions.slice(-6).map(e => (e.quality?.proposal.reason ?? '') + e.text)].join('\n'),
        [report.seq, o.source, stop?.seq, report.retained?.source, ...references(trials), ...references(decisions)]
      );
    }
    const audit = events.findLast(e => e.budgetAudit);
    if (audit?.budgetAudit)
      return result(
        '直近の監査での見込みは ' +
          amount(audit.budgetAudit.forecast) +
          '、上限は ' +
          amount(audit.budgetAudit.budget) +
          ' です。' +
          (audit.budgetAudit.shortfall ? '不足額は ' + amount(audit.budgetAudit.shortfall) + ' です。' : ''),
        [audit.seq]
      );
  }
  if (usability(q)) {
    const records = events.filter(e => e.rev === report.rev && e.task === 'T5' && qualityRatings(e).length);
    const wanted = Number(
      q
        .match(/(?:反復|第)(\d+)|(\d+)回目/)
        ?.slice(1)
        .find(Boolean)
    );
    const selected = wanted
      ? records.filter(e => e.iteration === wanted)
      : /初回|最初/.test(q)
        ? records.slice(0, 1)
        : records;
    if (!selected.length) return result('該当する模擬評価の記録はありません。', [report.seq]);
    return result(
      selected
        .map(
          e =>
            '反復 ' +
            e.iteration +
            '　' +
            qualityRatings(e)
              .map(f => f.aspect + ' ' + f.score + ' 点。' + f.evidence)
              .join(' ')
        )
        .join('\n'),
      references(selected)
    );
  }
  if (tests(q) || /判定|確認した|チェック|品質|点検/.test(q)) {
    const checks = events.filter(e => e.rev === report.rev && e.type === 'finish' && e.task === 'T5');
    const requested = Number(
      q
        .match(/(?:反復|第)(\d+)|(\d+)回目/)
        ?.slice(1)
        .find(Boolean)
    );
    const checkpoint = requested
      ? checks.find(e => e.iteration === requested)
      : /最初|初回/.test(q)
        ? checks[0]
        : /失敗|未達|修正|不具合|差し戻/.test(q)
          ? (checks.findLast(e => [...(e.reports ?? []), ...(e.userChecks ?? [])].some(c => !c.ok)) ?? checks.at(-1))
          : (checks.findLast(e => e.iteration === report.iteration) ?? checks.at(-1));
    if (!checkpoint) return result('この時点で該当する検査結果は記録されていません。', [report.seq]);
    const rows = [...(checkpoint.reports ?? []), ...(checkpoint.userChecks ?? [])];
    const failed = rows.filter(c => !c.ok);
    const focus = failed.length && /失敗|未達|不具合|差し戻|修正/.test(q) ? failed : rows;
    return result(
      '反復 ' +
        checkpoint.iteration +
        ' の検査です。' +
        (failed.length ? '未達は ' + failed.length + ' 件です。' : 'すべて合格しました。') +
        '\n' +
        focus.map(c => c.name + '(' + (c.ok ? '合格' : '未達') + '・' + c.target + ')').join('、'),
      [checkpoint.seq]
    );
  }
  if (/監査|方針|基準/.test(q)) {
    const brief = events.findLast(e => e.profile);
    if (brief?.profile) return result(brief.profile.focus.join('\n'), [brief.seq]);
  }
  if (
    /停止|止ま|中止|保留|ブロック/.test(q) &&
    ['paused', 'blocked', 'failed', 'cancelled', 'limit'].includes(report.status)
  )
    return result(events.at(-1)?.text ?? report.summary, [report.seq]);
  return undefined;
}
