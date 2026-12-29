import type {DatabaseSync} from 'node:sqlite';
import {agentJournal, journalSummary} from '../agents/agent-journal.ts';
import type {QuestionContext, QuestionView, ResponseRecord} from '../contracts/index.ts';
import {ledger} from '../persistence/consultation-ledger.ts';
import {readJson} from '../persistence/sqlite.ts';
import {exportSnapshot} from './report-snapshot.ts';

export function questionContextAt(db: DatabaseSync, id: string, at?: number): QuestionContext {
  if (at === undefined || !Number.isSafeInteger(at) || at < 1) throw Error('質問する時点を確認してください。');
  const snapshot = exportSnapshot(db, id, at, {activity: false});
  if (!snapshot) throw Object.assign(Error('指定した時点のレポートがありません。'), {status: 404});
  return {...snapshot, journal: agentJournal(db, snapshot.report)};
}

// The journal and replies stop at the selected report. The account includes
// newer charges and reservations so replay cannot restore an earlier budget.
export function questionView(db: DatabaseSync, id: string, at: number): QuestionView {
  const {journal, report} = questionContextAt(db, id, at);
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
