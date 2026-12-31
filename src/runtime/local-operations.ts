import type {Check, ReservedCall, Run, Task} from '../contracts/index.ts';
import {readRecoveryEffort} from '../models/agent-models.ts';
import {primaryRole} from '../shared/roles.ts';
import type {LocalProgram, OperationEvent, OperationReceipt, Outcome, Shortfall} from '../tools/operations/contract.ts';
import {collectReadings, readingNotice} from '../tools/operations/readings.ts';
import {fulfilled, runOperations} from '../tools/operations/session.ts';
import type {Runtime} from './runtime.ts';

export interface LocalAssignment {
  role: string;
  model: string;
  effort?: string | null;
  readRecoveryEffort?: string;
  prioritizeRead?: 'opening' | 'comparison' | 'late-comparison';
}

// Explicit capability from the local process, never a MissionInput field.
// The host owns the disposable app, any separate decision budget and the
// readback rules. It must not expose an external service to the dispatcher.
export interface LocalGrant {
  mission: string;
  open: (assignment: LocalAssignment) => LocalProgram;
  // Only opt in for information approved for the assigned author.
  discloseReads?: boolean;
  // Optional guidance to the host, never a new reservation or permission.
  readRecovery?: 'step' | 'plan-first' | 'compare-reads' | 'compare-late';
  // Opt in to a local failure report before drafting when there is no
  // completed read or possible effect. This is not a retry policy.
  onUnavailable?: 'stop';
  // A read-only assignment may require a verified result instead of a
  // partial report. Never treat this as authority to retry or to write.
  onIncompleteRead?: 'stop';
}

interface Session {
  grant: LocalGrant;
  started: boolean;
  halt?: Error;
  receipt?: OperationReceipt;
  reader?: {
    role: string;
    model: string;
    instance: string;
    referenceTime?: string;
    readings: ReturnType<typeof collectReadings>;
  };
}

const attached = new WeakMap<Run, Session>();
const used = new WeakSet<LocalGrant>();

// Inspect the same conditions before an estimate and again on the actual run.
// This check never opens a session or consumes the host's single-use grant.
export function localConflict(plan: Run['plan'], grant: LocalGrant) {
  const {config, delivery, tasks, catalog} = plan;
  if (used.has(grant) || !grant?.mission || config.mission !== grant.mission || typeof grant.open !== 'function')
    return 'grant' as const;
  if (plan.local || plan.researchOnly || plan.attachments?.length || plan.searches || tasks.some(t => t.webSearch))
    return 'inputs' as const;
  const author = tasks.find(t => t.id === 'T2');
  if (
    delivery.format !== 'text' ||
    delivery.convert ||
    !author ||
    !['general', 'document'].includes(author.workflow ?? '')
  )
    return 'workflow' as const;
  if (!['Generalist', 'Worker'].includes(primaryRole(author))) return 'author' as const;
  if (catalog.live && (!config.agentTools || !author.agentTools)) return 'tools' as const;
  if (plan.issues.length) return 'plan' as const;
  return undefined;
}

export function bindLocal(s: Run, grant: LocalGrant) {
  if (attached.has(s) || s.status !== 'running' || localConflict(s.plan, grant))
    throw Error('この依頼と実行条件ではローカル操作を開始できません。');
  used.add(grant);
  attached.set(s, {
    grant: {
      mission: grant.mission,
      open: grant.open.bind(grant),
      discloseReads: grant.discloseReads,
      readRecovery: grant.readRecovery,
      onUnavailable: grant.onUnavailable,
      onIncompleteRead: grant.onIncompleteRead
    },
    started: false
  });
  s.localOperations = {};
}

const labels: Record<Outcome, string> = {
  observed: '必要な読取を行いました。回答内容の正確さは未確認です。',
  confirmed: '変更の実行記録と対象の状態を照合しました。',
  already: '変更前に条件を満たしていたため変更を省略しました。',
  different: '対象の状態が依頼の条件と一致しません。',
  unattributed: '対象、実行者、操作、時点の一致を記録で確認できません。',
  unknown: '操作の結果または対象の状態を確認できません。',
  incomplete: '必要な操作または確認が不足しています。',
  invalid: '操作計画または要求の形式を確認できません。',
  infeasible: '提示された計画を現在の条件では実行できません。',
  stalled: '新しい情報が得られないため追加操作を停止しました。',
  limit: '操作回数の上限内で確認を終えられません。',
  denied: '提案された操作または確認は許可条件を満たしません。',
  blocked: '操作を完了できませんでした。'
};

function shortageText(issue: Shortfall) {
  if ('required' in issue) {
    const unit = {calls: '操作枠', turns: '判断枠', changes: '変更枠'}[issue.kind];
    return `提示された計画の${unit}が不足しています (必要 ${issue.required}、残り ${issue.available})。`;
  }
  return {
    plan: '提示された前提と必要な操作数が整合しません。',
    tool: '提示された計画に必要な機能が操作一覧にありません。',
    permission: '提示された計画で必要な変更の許可を確認できません。',
    readback: '提示された計画に使える状態確認の読取が登録されていません。'
  }[issue.kind];
}

// One deterministic explanation for the operator, the author and the audit.
// Do not echo proposed reasons, queries, tool names or response content.
export function explainOperations(receipt?: OperationReceipt): string {
  if (!receipt) return labels.incomplete;
  if (fulfilled(receipt)) return labels[receipt.outcome];
  const {shortfall, decision, failedCheck, unavailable, changes, confirmed, already} = receipt;
  const parts: string[] = [];
  if (receipt.handoffFailed)
    parts.push('選択した原文を原稿担当に引き渡せませんでした。開示の許可と入力枠を確認してください。');
  if (decision)
    parts.push(
      {
        unavailable: '操作の判断を取得できませんでした。',
        invalid: '操作の判断が指定の形式を満たしません。',
        declined: '操作担当が続行を見送りました。'
      }[decision]
    );
  if (receipt.outcome === 'blocked' && decision === 'declined' && receipt.readConcern) {
    const reason = {
      stop_target: '対象または時点を特定できない',
      stop_coverage: '必要な範囲を網羅できない',
      stop_detail: '必要な値を裏付けられない',
      stop_conflict: '取得した記録が食い違う',
      stop_tool: '必要な機能を見つけられない',
      stop_capacity: '残りの枠で調査を終えられない',
      stop_access: 'アクセス権を確認できない',
      stop_safety: '安全な続行を確認できない',
      stop_other: 'その他の理由で調査を続けられない'
    }[receipt.readConcern];
    if (typeof reason === 'string') parts.push('調査担当の申告では「' + reason + '」とのことです。');
  }
  if (failedCheck)
    parts.push(
      {prepare: '変更案の事前照合', before: '変更前の確認', after: '変更後の確認', final: '最後の再照合'}[failedCheck] +
        'で停止しました。'
    );
  if (shortfall) {
    parts.push(shortageText(shortfall));
    for (const issue of receipt.additionalShortfalls ?? []) parts.push(shortageText(issue));
    if (receipt.demand) {
      const d = receipt.demand;
      parts.push(
        `残りの情報取得・説明 ${d.information}、追加ページ ${d.pages}、変更 ${d.changes}、事前照合 ${d.preparation}、前後検査 ${d.stateChecks}、最終再照合 ${d.rechecks}。`,
        `ホスト設定 ${d.hostLimit}、実行機能の上限 ${d.sessionLimit}。`
      );
    }
  } else if (!decision) parts.push(labels[receipt.outcome]);
  if (receipt.requiredReads && !receipt.requiredChanges)
    parts.push(
      `完全な読取 ${receipt.reads} 件、計画の最低 ${receipt.requiredReads} 件。必要な根拠が揃ったことは確認できていません。`
    );
  if (unavailable)
    parts.push(`読取の途中切れ ${unavailable.truncated}、空 ${unavailable.empty}、失敗 ${unavailable.failed}。`);
  parts.push(`変更の試行 ${changes}、照合済み ${confirmed}、変更不要 ${already}。`);
  if (changes) parts.push('変更が反映された可能性があります。再送する前に実行記録と現在の状態を確認してください。');
  return parts.join('');
}

export function operationCheck(s: Run): Check | undefined {
  if (!s.localOperations) return;
  const receipt = attached.get(s)?.receipt;
  const valid = receipt && s.localOperations.receipt === receipt;
  return {
    target: 'T2',
    ok: !!valid && fulfilled(receipt),
    name: 'ローカル操作　' + explainOperations(valid ? receipt : undefined)
  };
}

function notice(receipt: OperationReceipt | undefined) {
  const counts = receipt
    ? ' 読取 ' +
      receipt.reads +
      '、変更の受付 ' +
      receipt.accepted +
      '、実行記録 ' +
      receipt.attributed +
      '、状態照合済みの変更 ' +
      receipt.confirmed +
      '、変更不要 ' +
      receipt.already +
      '。'
    : '';
  return (
    '\nローカル操作の検査結果　' +
    explainOperations(receipt) +
    (receipt && fulfilled(receipt) ? counts : '') +
    '実行と観測を区別し、未確認の操作を完了したと報告しないでください。'
  );
}

// Only an established, read-only shortfall can skip a partial report.
// A lost reply, a bad cursor or an unclassified error is not covered
// by a host classification of a settled read failure.
function incompleteRead(receipt: OperationReceipt, events: OperationEvent[]) {
  if (!receipt.requiredReads || receipt.requiredChanges || receipt.changes || receipt.already || receipt.selectedReads)
    return false;
  if (
    receipt.outcome !== 'infeasible' &&
    receipt.outcome !== 'incomplete' &&
    !(receipt.outcome === 'blocked' && receipt.decision === 'declined')
  )
    return false;
  const classified = events.filter(e => e.kind === 'read' && !e.result.ok && e.result.failure).length;
  return classified === receipt.failures && events.every(e => e.kind !== 'change');
}

export async function prepareLocal(runtime: Runtime, s: Run, task: Task, call: ReservedCall, signal: AbortSignal) {
  if (!s.localOperations || !['T2', 'T4'].includes(task.id)) return;
  const session = attached.get(s);
  if (!session || s.status !== 'running' || s.rev !== 1 || s.plan.config.mission !== session.grant.mission)
    throw Error('ローカル操作の実行条件が変わりました。');
  const live = s.plan.catalog.live;
  const room =
    (call.upperInput ?? 0) -
    Buffer.byteLength(call.prompt ?? '') -
    Buffer.byteLength(JSON.stringify(call.format ?? {})) -
    512;
  const starting = task.id === 'T2' && !session.started;
  if (starting) {
    session.started = true;
    const role = primaryRole(task);
    const allowed =
      ['Generalist', 'Worker'].includes(role) &&
      !task.join &&
      !task.webSearch &&
      !call.parts?.length &&
      (!live ||
        (s.plan.config.agentTools && task.agentTools && call.shellAllowance && room >= 512 && !runtime.liveTrace));
    if (allowed) {
      signal.throwIfAborted();
      try {
        const step =
          session.grant.discloseReads === true &&
          (session.grant.readRecovery === 'step' ||
            session.grant.readRecovery === 'plan-first' ||
            session.grant.readRecovery === 'compare-reads' ||
            session.grant.readRecovery === 'compare-late')
            ? readRecoveryEffort(task, s.plan.catalog, call)
            : undefined;
        const host = session.grant.open({
          role,
          model: call.model,
          effort: call.effort,
          ...(step ? {readRecoveryEffort: step} : {}),
          ...(step && session.grant.readRecovery === 'plan-first' ? {prioritizeRead: 'opening'} : {}),
          ...(step && session.grant.readRecovery === 'compare-reads' ? {prioritizeRead: 'comparison'} : {}),
          ...(step && session.grant.readRecovery === 'compare-late' ? {prioritizeRead: 'late-comparison'} : {})
        });
        const {receipt, events, referenceTime} = await runOperations(host, signal);
        signal.throwIfAborted();
        session.receipt = Object.freeze(receipt);
        s.localOperations.receipt = session.receipt;
        // An unaccepted first decision (including its one fresh attempt)
        // cannot ground a draft. Do not infer a missing tool, or suppress
        // a report about a committed plan, a lost reply or a prior effect.
        const invalidOpening =
          receipt.decision === 'invalid' &&
          receipt.turns === (receipt.openingFailure ? 2 : 1) &&
          !receipt.requiredReads &&
          !receipt.requiredChanges &&
          !receipt.prepared &&
          !receipt.calls &&
          !events.length;
        if (
          session.grant.onUnavailable === 'stop' &&
          (receipt.outcome === 'infeasible' ||
            (receipt.outcome === 'blocked' && (receipt.decision === 'declined' || invalidOpening))) &&
          !receipt.failures &&
          !receipt.changes &&
          !receipt.already &&
          !receipt.reads &&
          !events.some(e => e.kind === 'read' && e.result.ok && !e.result.truncated)
        )
          session.halt = Error('ローカル操作が成立しなかったため原稿作成を開始しません。');
        else if (session.grant.onIncompleteRead === 'stop' && incompleteRead(receipt, events))
          session.halt = Error('調査の成立を確認できないため原稿作成を開始しません。');
        if (!session.halt && live && session.grant.discloseReads === true)
          session.reader = {
            role,
            model: call.model,
            instance: task.instance,
            referenceTime,
            readings: collectReadings(events)
          };
      } catch {
        signal.throwIfAborted();
        throw Error('ローカル操作を確認できないため再送を停止しました。');
      }
    }
  }
  const message = notice(session.receipt);
  const reader = session.reader;
  let packet = '';
  if (
    live &&
    Buffer.byteLength(message) <= room &&
    task.id === 'T2' &&
    reader &&
    !runtime.liveTrace &&
    call.shellAllowance &&
    !call.webSearch &&
    !task.join &&
    task.agentTools &&
    s.plan.config.agentTools &&
    primaryRole(task) === reader.role &&
    call.model === reader.model &&
    task.instance === reader.instance
  ) {
    // Only the same authorized author may receive the fixed reference
    // alongside the readings. Charge it to the same byte allowance.
    const context =
      reader.referenceTime && reader.readings.pages.length
        ? '\n依頼の相対日時を解釈する基準時刻 (UTC) は ' +
          reader.referenceTime +
          ' です。各記録や操作の時点は別に確認してください。'
        : '';
    const remaining = Math.min(12288, room - Buffer.byteLength(message)) - Buffer.byteLength(context);
    const source = remaining > 0 ? readingNotice(reader.readings, session.grant.mission, remaining) : '';
    if (source) packet = context + source;
  }
  // A selected source is mandatory, even on a smaller repair call. Do
  // not send a generic draft request when its grounding cannot be given.
  if (task.id === 'T2' && session.receipt?.selectedReads && !packet) {
    session.receipt = Object.freeze({...session.receipt, outcome: 'incomplete', handoffFailed: true});
    s.localOperations.receipt = session.receipt;
    session.halt = Error('選択した原文を引き渡せないため原稿作成を停止しました。');
  }
  if (starting || (task.id === 'T2' && session.halt)) {
    runtime.record(s, 'local_operations', operationCheck(s)!.name, {
      task: task.id,
      agent: task.agent,
      instance: task.instance
    });
    if (session.halt) throw session.halt;
  }
  if (live && Buffer.byteLength(message) <= room) call.prompt += message + packet;
}

// The scheduler has drained the batch and released only unsent requests.
// Match the exact local stop so a transport or concurrent failure cannot
// take this path or have its reservation cleared.
export function finishUnavailable(runtime: Runtime, s: Run, failures: readonly {task: Task; error: unknown}[]) {
  const session = attached.get(s);
  if (!session?.halt || !failures.some(f => f.task.id === 'T2' && f.error === session.halt)) return false;
  s.inflight = s.inflight.filter(id => id !== 'T2');
  if (failures.length !== 1 || (s.plan.catalog.live && s.reserved)) return false;
  const check = operationCheck(s);
  if (!check || check.ok || s.localOperations?.receipt !== session.receipt) return false;
  if (!s.plan.catalog.live) s.reserved = 0;
  s.reports = [check];
  const advice = runtime.advise(s, {phase: 'execution', reports: s.reports, work: [], stop: 'operations'});
  s.status = 'failed';
  runtime.record(s, 'error', session.halt.message + advice.text);
  return true;
}
