import type {Ledger} from '../contracts/index.ts';

// Consultations can reserve and settle money between mission events.
export function questionLedgerVersion(account?: Ledger) {
  return account?.count ? [account.count, account.spent, account.held, account.pending].join('-') : '';
}
