import type {DatabaseSync, StatementSync} from 'node:sqlite';
import type {
  AgentRecord,
  Answer,
  ArtifactPart,
  Journal,
  JournalEntry,
  JournalSummary,
  Plan,
  PredictionMetrics,
  Ranking,
  Report,
  Research,
  RunEvent,
  SummaryTable
} from '../contracts/index.ts';
import {isAgentTask, targeted} from '../fleet/formation.ts';
import {readJson} from '../persistence/sqlite.ts';
import {clean} from '../planning/attachments.ts';
import {apiNames, money as amount} from '../shared/metrics.ts';
import {assignmentName, byInstance, eventTask, primaryRole, roleLabel} from '../shared/roles.ts';

interface RecordedOutput
  extends Partial<Pick<Answer, 'preview' | 'file' | 'sections'>>,
    Partial<Pick<ArtifactPart, 'requirements' | 'languages' | 'summary' | 'extension'>>,
    Partial<Pick<Research, 'citations' | 'perspective' | 'text'>>,
    Partial<Pick<PredictionMetrics, 'validation' | 'test' | 'goals'>>,
    Partial<Pick<Ranking, 'best' | 'results'>> {
  note?: string;
  simulation?: boolean;
  assignments?: unknown[];
  points?: string[];
  table?: SummaryTable;
  statistics?: SummaryTable;
}

// Rebuild each instance's work from the append-only audit. No second copy of
// attachments, prompts, raw model output, or private reasoning is necessary.
// Always resolve role and task ownership using the definition at the event.
const apiName = (api: string) => apiNames[api] ?? 'モデル';

// Read only the structured output committed with this exact finish event.
// Do not use Runtime.files() here. It includes earlier iterations, which
// could attribute another instance's result to this one during a replay.
function outputNote(read: StatementSync, run: string, e: RunEvent) {
  const name = e.files?.find(f =>
    /^(research-[1-3]|spec|findings|draft|answer|metrics|candidates|review|usability-1)\.json$/.test(f)
  );
  if (!name) return;
  const json = read.get(run, e.rev, e.iteration, name)?.body;
  if (!json) return;
  const data = readJson<RecordedOutput>(json);
  const line = (s: unknown) => clean(String(s)).replace(/\s+/g, ' ').trim().slice(0, 240);
  if (!e.support && data.note) return line(data.note);
  if (name.startsWith('research-')) {
    const sources = (data.citations ?? []).slice(0, 4).map(c => line(c.title) + ' ' + line(c.url));
    return (
      '調査の観点は「' +
      line(data.perspective) +
      '」です。' +
      line(data.text) +
      (sources.length ? '\n出典　' + sources.join('\n') : '')
    );
  }
  if (data.validation)
    return (
      '最終評価では ' +
      data.validation.count +
      ' 件中 ' +
      data.validation.correct +
      ' 件が正解です。予測は ' +
      data.test +
      ' 件です。'
    );
  if (data.best && data.results)
    return (
      data.results.length +
      ' 候補を比較し、' +
      line(data.results.find(c => c.id === data.best)?.name) +
      ' を選択しました。'
    );
  if (data.goals) return '必要な成果は ' + data.goals.map(line).join('、') + ' です。';
  if (data.simulation && data.assignments)
    return '模擬実行で ' + data.assignments.length + ' 件の割り当てを記録しました。';
  if (data.requirements && data.extension)
    return (
      line(data.summary) + ' 形式は ' + line(data.extension) + '、確認項目は ' + data.requirements.length + ' 件です。'
    );
  if (data.preview)
    return '出力は ' + data.file + ' です。' + data.preview.count + ' 行、' + data.preview.columns.length + ' 列です。';
  if (data.sections?.length) return '構成は ' + data.sections.map(s => line(s.heading)).join('、') + ' です。';
  const table = data.table ?? data.statistics;
  if (table?.tables) return table.tables + ' 件の表、計 ' + table.count + ' 行のデータを対象にしました。';
  if (data.points?.length) return '確認した論点は ' + data.points.length + ' 件です。';
  return undefined;
}

export function journalEvents(db: DatabaseSync, report: Report) {
  return db
    .prepare("SELECT json_remove(data,'$.report') AS entry FROM events WHERE run=? AND seq<=? ORDER BY seq")
    .all(report.id, report.seq)
    .map(row => readJson<RunEvent>(row.entry));
}

export function agentJournal(db: DatabaseSync, report: Report): Journal {
  const events = journalEvents(db, report);
  const members = new Map<string, AgentRecord>();
  const read = db.prepare('SELECT body FROM artifacts WHERE run=? AND rev=? AND iteration=? AND name=?');
  const officers: Record<string, JournalEntry[]> = {Reporter: [], Manager: [], Observer: [], Router: [], Verifier: []};
  let plan: Plan | undefined, definition: number | undefined;
  for (const e of events) {
    const log = (member: {entries: JournalEntry[]}, type: string, text: string, task = e.task) =>
      member.entries.push({seq: e.seq, rev: e.rev, iteration: e.iteration, task, type, text});
    const officer = (role: string, text = e.text) => log({entries: officers[role]}, e.type, text);
    if (
      e.role &&
      Object.hasOwn(officers, e.role) &&
      ['role_opinion', 'role_skipped', 'model_call', 'usage', 'decision_skipped'].includes(e.type)
    )
      officer(e.role);
    if (
      e.estimate ||
      ['plan', 'replan', 'classification', 'role_joined', 'model_change', 'retry', 'fleet_assessment'].includes(e.type)
    )
      officer('Manager');
    if (e.budgetAudit || e.advice || e.intervention || e.quality || e.type === 'observer_brief') officer('Observer');
    if (['complete', 'blocked', 'limit', 'cancel', 'error', 'paused', 'observation', 'replan', 'plan'].includes(e.type))
      officer('Reporter', e.seq === report.seq ? report.summary : e.text);
    if (e.definition) {
      plan = e.definition;
      definition = e.seq;
      for (const member of members.values()) member.active = false;
      for (const t of plan.tasks.filter(isAgentTask)) {
        const id = byInstance(t);
        let member = members.get(id);
        if (!member) {
          const role = primaryRole(t);
          member = {
            id,
            label: roleLabel(role),
            role,
            active: true,
            aliases: [],
            roles: [],
            tasks: [],
            entries: [],
            calls: [],
            cost: 0,
            live: report.live
          };
          members.set(id, member);
        }
        member.active = true;
        const assigned = plan.formation?.instances.find(i => i.id === id);
        if (assigned) {
          member.count = assigned.count;
          member.ordinal = assigned.ordinal;
          member.behavior = assigned.behavior ?? assignmentName(assigned, plan.tasks);
        }
        // Old snapshots may contain a task nickname. It is searchable only.
        if (t.label && t.label !== member.label && !member.aliases.includes(t.label)) member.aliases.push(t.label);
        if (!member.roles.includes(t.role)) member.roles.push(t.role);
        if (t.duty && !member.roles.includes(t.duty)) member.roles.push(t.duty);
        if (!member.tasks.some(job => job.id === t.id && job.rev === e.rev)) {
          member.tasks.push({
            id: t.id,
            name: t.perspective || t.name,
            role: t.role,
            cap: t.cap,
            duty: t.duty,
            local: !!t.tool && !t.quality,
            rev: e.rev,
            seq: e.seq,
            model: t.model,
            decision: t.models?.decision?.model,
            effort: t.effort,
            reason: t.reason,
            dependencies: t.deps
          });
          log(
            member,
            'assignment',
            t.name + 'を担当します。' + (t.perspective ? '観点は「' + t.perspective + '」です。' : ''),
            t.id
          );
          if (e.type === 'role_joined') log(member, 'role_joined', e.text, t.id);
        }
      }
    }
    if (!plan) continue;
    if (e.type === 'steer' || e.type === 'undo')
      for (const m of members.values()) {
        if (
          m.active &&
          (e.target === 'fleet' || plan.tasks.some(t => byInstance(t) === m.id && targeted(t, e.target ?? '')))
        )
          log(
            m,
            'instruction',
            e.type === 'undo'
              ? '直前の未反映の指示は取り消されました。'
              : '追加指示を受け取りました。次の仕様に反映するかを確認します。'
          );
      }
    if (e.type === 'retry')
      for (const job of plan.tasks.filter(t => t.quality && e.affected?.includes(t.id))) {
        const m = members.get(byInstance(job));
        if (m)
          log(
            m,
            e.phase === 'enhancement' ? 'improvement' : 'repair',
            e.targets?.includes(job.id) ? e.text : '関連作業の変更に伴い再検証します。',
            job.id
          );
      }
    if (e.type === 'finish' && e.task === 'T5') {
      for (const t of plan.tasks.filter(isAgentTask)) {
        const related = (e.reports ?? []).filter(check => check.target === t.id);
        if (!related.length) continue;
        const member = members.get(byInstance(t));
        if (member)
          log(member, 'verification', related.map(c => c.name + '(' + (c.ok ? '合格' : '未達') + ')').join('、'), t.id);
      }
    }
    for (const message of e.sent ?? []) {
      const sender = members.get(message.from);
      if (sender) log(sender, 'handoff', message.target + '(' + message.to + ')に成果を通知しました。', message.task);
    }
    const task = eventTask(plan, e);
    if (!task || !isAgentTask(task)) continue;
    const member = members.get(e.instance ?? byInstance(task));
    if (!member) continue;
    switch (e.type) {
      case 'tool_proposed':
      case 'tool_declined':
      case 'tool_requested':
      case 'tool_staged':
      case 'tool_published':
      case 'tool_rejected':
      case 'shell_result':
      case 'shell_error':
        log(member, 'tool', e.text);
        break;
      case 'tool_result':
      case 'tool_error':
      case 'experiment_stop':
      case 'experiment':
        log(member, 'improvement', e.text);
        break;
      case 'coordination':
        log(member, 'handoff', e.text);
        break;
      case 'fleet_assessment':
        log(member, 'assessment', e.text);
        break;
      case 'start': {
        const deps = (e.inputs ?? []).map(i => i.task);
        log(
          member,
          'start',
          task.name +
            'を開始しました。' +
            (e.queue ? '優先度は ' + e.queue.priority + ' です。' : '') +
            (deps.length ? '参照した作業は ' + deps.join('、') + ' です。' : '')
        );
        break;
      }
      case 'model_call':
        log(
          member,
          'call',
          apiName(e.api ?? '') +
            ' で ' +
            e.model +
            (report.live ? ' を呼び出しました。' : ' の動作を模擬しました。') +
            (e.effort ? '推論量は ' + e.effort + ' です。' : '')
        );
        if (e.received?.length)
          log(
            member,
            'handoff',
            'モデル入力の参照元は ' +
              e.received.map(i => i.task + '(E' + i.event_id?.split('-').at(-1) + ')').join('、') +
              ' です。'
          );
        break;
      case 'usage':
        if (e.input === undefined || e.output === undefined || e.cost === undefined || !e.model || !e.api) break;
        member.cost += e.cost;
        member.calls.push({
          seq: e.seq,
          task: task.id,
          api: e.api,
          model: e.model,
          effort: e.effort,
          cost: e.cost,
          input: e.input,
          output: e.output,
          searchCalls: e.searchCalls
        });
        log(
          member,
          'usage',
          apiName(e.api ?? '') +
            ' / ' +
            e.model +
            ' の使用量は ' +
            (e.input + e.output) +
            ' トークン、推計費用は ' +
            amount(e.cost) +
            ' です。'
        );
        if (e.assessment?.text) log(member, 'decision', '判定結果　' + e.assessment.text);
        if (e.searchCalls != null)
          log(member, 'search', '応答で確認した外部 Web 検索は ' + e.searchCalls + ' 回です。');
        break;
      case 'finish': {
        const files = (e.files ?? []).join('、');
        const intro = e.reusedFrom
          ? '仕様 v' + e.reusedFrom + ' の結果を再利用しました。'
          : task.name + 'を完了しました。';
        const search = e.research
          ? e.research.simulated
            ? '調査は模擬実行です。'
            : '出典は ' + e.research.citations + ' 件です。'
          : '';
        const note = outputNote(read, report.id, e);
        log(
          member,
          'result',
          intro + search + (files ? '成果物は ' + files + ' です。' : '') + (note ? '\n' + note : '')
        );
        if (e.support?.note) log(member, 'review', clean(e.support.note));
        if (e.support?.checks)
          log(
            member,
            'verification',
            e.support.checks.map(c => c.name + '(' + (c.ok ? '合格' : '未達') + ')').join('、')
          );
        for (const {fuzzy: f} of e.support?.checks ?? [])
          if (f)
            log(
              member,
              'fuzzy',
              f.aspect + 'は ' + f.score + ' 点(' + f.label + ')です。' + f.evidence + ' ' + (f.proposal ?? '')
            );
        break;
      }
      case 'invalid':
      case 'effort_change':
      case 'model_change':
      case 'decision_skipped':
        log(member, e.type, e.text);
        break;
    }
  }
  if (officers.Reporter.at(-1)?.seq !== report.seq)
    officers.Reporter.push({
      seq: report.seq,
      rev: report.rev,
      iteration: report.iteration,
      type: 'report',
      text: report.summary
    });
  if (!plan || definition === undefined) throw Error('記録からフリートを復元できません。');
  return {members: [...members.values()], officers, events, plan, definition};
}

export function journalSummary(member: AgentRecord): JournalSummary {
  const {id, role, label, ordinal, count, behavior, roles, cost, active, entries} = member;
  return {id, role, label, ordinal, count, behavior, roles, cost, active, entries};
}
