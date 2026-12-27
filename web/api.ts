import type {
  Control,
  DashboardInfo,
  Ledger,
  MissionInput,
  Plan,
  Question,
  QuestionView,
  ResponseRecord,
  RunSummary,
  RunUpdate
} from '../src/contracts/index.ts';
import {questionLedgerVersion} from '../src/shared/question-ledger.ts';

export function messageFor(error: unknown) {
  return error instanceof Error ? error.message : '処理を完了できませんでした。';
}

async function request<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const res = await fetch(
    '/api/' + path,
    body
      ? {
          method: 'POST',
          signal,
          headers: {'Content-Type': 'application/json', 'X-Friday': '1'},
          body: JSON.stringify(body)
        }
      : {signal}
  );
  if (!res.ok) {
    const problem: {error?: string} = await res.json();
    throw Object.assign(Error(problem.error ?? 'リクエストを処理できませんでした。'), {status: res.status});
  }
  return res.json();
}

export const api = {
  info: () => request<DashboardInfo>('info'),
  refreshModels: () => request<{ok: true}>('models/refresh', {}),
  plan: (mission: MissionInput, signal?: AbortSignal) => request<Plan>('plan', mission, signal),
  start: (mission: MissionInput) => request<{id: string}>('runs', mission),
  control: (id: string, control: Control) => request<{ok: true}>('runs/' + id + '/control', control),
  history: (all = false) => request<RunSummary[]>(all ? 'runs?all=1' : 'runs'),
  remove: (ids: string[]) => request<{deleted: string[]}>('runs/delete', {ids, confirm: true}),
  read: (id: string, after: number, changes: boolean, account?: Ledger, trace?: number) => {
    const version = questionLedgerVersion(account);
    return request<RunUpdate>(
      'runs/' +
        id +
        '?after=' +
        after +
        (trace == null ? '' : '&trace=' + trace) +
        (changes ? (version ? '&questions=' + version : '') + '&changes=1' : '')
    );
  },
  questions: (id: string, at: number) => request<QuestionView>('runs/' + id + '/questions?at=' + at),
  ask: (id: string, question: Question) => request<ResponseRecord>('runs/' + id + '/questions', question)
};
