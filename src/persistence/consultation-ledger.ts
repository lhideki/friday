import type {DatabaseSync} from 'node:sqlite';
import type {Ledger, Run} from '../contracts/index.ts';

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

export function syncQuestions(db: DatabaseSync, s?: Run) {
  if (!s) return;
  const account = ledger(db, 'question:' + s.id);
  if (account.count) s.questionUsage = account;
}
