import {createHash, randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {Assessment, Bill, Consultation, Ledger, MissionInput, Plan, Receipt, Run} from '../contracts/index.ts';
import {runLanguage} from '../models/language.ts';
import {readJson} from '../persistence/sqlite.ts';
import type {Runtime} from './runtime.ts';
import {ModelHttpError} from '../models/http-error.ts';

// Only the commitment to the draft and validated structured results are
// stored here. No prompt, attachment bytes or credential goes to disk.
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// Bind the browser confirmation to the reviewed data and officer terms.
// Never trust a client-supplied list of jobs or substitute a different key's model.
export function reviewConsent({config, resolved, officers, searches}: Plan) {
  return digest([
    config.finalReview,
    config.mission,
    config.model,
    config.mode,
    config.allowJoins,
    config.budgetMode,
    config.budget,
    config.iterations,
    config.seconds,
    resolved,
    searches,
    officers
  ]);
}
const conflict = (text: string) => Object.assign(Error(text), {status: 409});
export const draftScope = (id: unknown) =>
  typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id) ? 'draft:' + id : undefined;

export function ledger(db: DatabaseSync, scope: string): Ledger {
  const row = db
    .prepare(
      `SELECT coalesce(sum(amount),0) spent,count(*) count,coalesce(sum(state!='settled'),0) pending,
    coalesce(sum(CASE WHEN state='pending' THEN amount ELSE json_extract(data,'$.reserved') END),0) held
    FROM consultations WHERE scope=?`
    )
    .get(scope);
  if (!row) throw Error('費用の履歴が見つかりません。');
  return {spent: Number(row.spent), count: Number(row.count), pending: Number(row.pending), held: Number(row.held)};
}

// A question can be answered while a batch is in flight. Keep its paid or
// reserved amount separate from task reservations and from past checkpoints.
export const workBudget = (s: Run) => s.plan.config.budget - (s.questionUsage?.spent ?? 0);
export function syncQuestions(db: DatabaseSync, s?: Run) {
  if (!s) return;
  const account = ledger(db, 'question:' + s.id);
  if (account.count) s.questionUsage = account;
}

export function planKey(config: MissionInput) {
  return digest([
    config.mission,
    config.attachments ?? [],
    config.mode ?? 'fleet',
    config.strategy ?? 'auto',
    config.model ?? '',
    config.iterations ?? null,
    config.seconds ?? null,
    config.live !== false,
    config.allowJoins !== false,
    ...(config.finalReview ? [config.finalReview] : [])
  ]);
}

// Only a server-issued result for this exact draft may change Auto or the
// repair allowance. Charges for previous estimates still count after edits.
export function planningReceipt(db: DatabaseSync, config: MissionInput): Receipt | undefined {
  const scope = draftScope(config.draftId);
  if (config.live === false) return;
  if (!scope && !config.estimateId) return;
  if (!scope) throw conflict('この下書きの推定がありません。もう一度推定してください。');
  const rows = db.prepare('SELECT id,amount,data,state,run FROM consultations WHERE scope=? ORDER BY rowid').all(scope);
  if (!rows.length && config.estimateId) throw conflict('この下書きの推定がありません。もう一度推定してください。');
  if (!rows.length) return;
  if (rows.some(r => r.run)) throw conflict('この推定は実行済みです。新しい実行を選んでください。');
  if (rows.some(r => r.state !== 'settled'))
    throw conflict('推定の使用量が未確認です。再送せず、利用状況を確認してください。');
  const last = rows[rows.length - 1],
    info = readJson<Bill<Assessment>>(last.data);
  const costs = rows.flatMap(row => readJson<Bill<Assessment>>(row.data).usage);
  const applied = !!(config.estimateId && last.id === config.estimateId && info.key === planKey(config));
  if (config.estimateId && !applied) throw conflict('推定後に条件が変わりました。もう一度推定してください。');
  return {
    count: rows.length,
    spent: rows.reduce((n, row) => n + Number(row.amount), 0),
    usage: costs,
    ...(applied ? {assessment: info.assessment, model: info.model, effort: info.effort, fallback: info.fallback} : {})
  };
}

// The explicit estimate or question is the request. Deduplicate its ID and
// persist a reservation before sending anything, including a Decisions call.
export async function consult<T>(
  runtime: Runtime,
  {scope, run = null, job, limit, requestId = randomUUID(), kind, interpret, key}: Consultation<T>
) {
  const {provider, db} = runtime;
  if (!provider) throw Error('モデルの接続を確認してください。');
  if (!draftScope(requestId)) throw Error('処理の識別子を確認してください。');
  if (db.prepare('SELECT 1 FROM consultations WHERE id=?').get(requestId))
    throw conflict('この要求はすでに受け付けました。重複して送信しません。');
  const account = ledger(db, scope);
  if (account.pending) throw conflict('未精算の呼び出しがあるため再送しません。');
  if (job.ceiling > limit - account.spent) throw conflict('残予算が予約額を下回っています。');
  if (!run && db.prepare('SELECT 1 FROM consultations WHERE scope=? AND run IS NOT NULL').get(scope))
    throw conflict('この推定は実行済みです。新しい実行を選んでください。');
  const usage: Bill<T>['usage'] = [];
  const bill: Bill<T> = {
    kind,
    role: job.role,
    model: job.calls[job.calls.length - 1].model,
    effort: job.calls[job.calls.length - 1].effort,
    usage,
    key
  };
  let sent: number | undefined,
    failure: ModelHttpError | undefined,
    spent = 0;
  db.prepare('INSERT INTO consultations(id,scope,run,amount,state,data) VALUES(?,?,?,?,?,?)').run(
    requestId,
    scope,
    run,
    job.ceiling,
    'pending',
    JSON.stringify(bill)
  );
  const controller = new AbortController();
  if (run) {
    syncQuestions(db, runtime.active.get(run));
    runtime.questionAborters.set(run, controller);
  }
  try {
    const data = await runLanguage(provider, job, {
      agents: runtime.agents,
      scope: run ?? scope,
      signal: AbortSignal.any([AbortSignal.timeout(90000), controller.signal]),
      before(meta) {
        sent = meta.cap;
      },
      settle(meta, amount) {
        sent = undefined;
        spent += amount.cost;
        usage.push({...meta, ...amount});
      },
      skip(meta) {
        sent = undefined;
        bill.denied = meta.httpStatus;
      }
    });
    controller.signal.throwIfAborted();
    bill.assessment = interpret(data);
  } catch (error) {
    if (error instanceof ModelHttpError) failure = error;
    bill.fallback = controller.signal.aborted
      ? '実行を中止したため、確認できた記録を使用します。'
      : kind === 'estimate'
        ? 'モデルの提案を検証できなかったため、端末内の推定を使用します。'
        : 'モデルの回答を検証できなかったため、確認できた記録を使用します。';
  } finally {
    if (run) runtime.questionAborters.delete(run);
  }
  if (!run || !runtime.active.has(run)) runtime.agents.release(run ?? scope);
  const unknown = sent !== undefined || spent > job.ceiling || usage.some(row => row.cost > row.cap);
  if (unknown)
    bill.fallback = (failure ? failure.message + ' ' : '') + '使用量が不明か予約額を超えたため、再送を停止しました。';
  bill.cost = spent;
  bill.reserved = sent ?? 0;
  db.prepare('UPDATE consultations SET amount=?,state=?,data=? WHERE id=?').run(
    spent + bill.reserved,
    unknown ? 'unknown' : 'settled',
    JSON.stringify(bill),
    requestId
  );
  if (run) syncQuestions(db, runtime.active.get(run));
  if (!controller.signal.aborted)
    runtime.observations.language(requestId, provider.catalog, 1, usage, !!bill.assessment);
  return {bill, id: requestId, unknown};
}
