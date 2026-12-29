import type {Ledger, Run} from '../contracts/index.ts';

// Consultations can reserve and settle money between mission events.
export function questionLedgerVersion(account?: Ledger) {
  return account?.count ? [account.count, account.spent, account.held, account.pending].join('-') : '';
}

// The ledger's spent amount already includes held question reservations.
// Never subtract held again or release it when checking a task budget.
export const workBudget = (s: Run) => s.plan.config.budget - (s.questionUsage?.spent ?? 0);

export const remainingWorkBudget = (s: Run) => workBudget(s) - s.cost - s.reserved;
