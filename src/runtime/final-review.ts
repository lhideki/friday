import {consultModel, consultOfficer} from '../agents/officers.ts';
import {readingJob, reasons} from '../agents/reviewer.ts';
import type {Answer, Check, Findings, Reading, ReviewTarget, Run, WritingSpec} from '../contracts/index.ts';
import {publicJob} from '../models/language.ts';
import {clean} from '../planning/attachments.ts';
import {documentEvidence} from '../reporting/document-design.ts';
import {nextIteration} from './refinement.ts';
import {workBudget} from '../shared/question-ledger.ts';
import type {Runtime} from './runtime.ts';

const targetName = (target: ReviewTarget) => (target === 'answer' ? '回答' : '報告書');
const timedOut = (s: Run) => s.ms + Date.now() - s.clock >= s.plan.config.seconds * 1000;

// Read only the checked outputs. Never send the draft, internal deliberations,
// previous verdicts, attachments, tool input or another run's material.
function material(runtime: Runtime, s: Run, target: ReviewTarget) {
  if (s.plan.attachments.length || !s.done.includes('T5') || !s.results.T4) return;
  const files = runtime.textFiles(s.id, s.rev, s.iteration);
  const answer = JSON.parse(files['answer.json']) as Answer;
  const spec = JSON.parse(files['spec.json']) as WritingSpec;
  const findings = JSON.parse(files['findings.json']) as Findings;
  if (
    !files['answer.md'] ||
    answer.file ||
    answer.table ||
    answer.comparison ||
    answer.downloads?.length ||
    answer.preview ||
    answer.simulated ||
    answer.previewOnly
  )
    return;
  const candidate = target === 'report' ? s.finalReview?.candidate : undefined;
  if (target === 'report' && (!candidate?.document || candidate.rev !== s.rev || candidate.iteration !== s.iteration))
    return;
  const criteria = [...new Set([...(spec.criteria ?? []), ...findings.points])];
  const evidence = documentEvidence(s, files).filter(d => d.id.startsWith('research-'));
  const context = {
    mission: s.plan.config.mission,
    criteria,
    answer: files['answer.md'],
    ...(evidence.length ? {evidence} : {}),
    ...(candidate ? {report: candidate.document, note: candidate.note} : {})
  };
  const encoded = JSON.stringify(context);
  if (clean(encoded) !== encoded) return;
  return {context, bytes: Buffer.byteLength(encoded), sections: (candidate?.document ?? answer).sections.length};
}

async function read(runtime: Runtime, s: Run, target: ReviewTarget) {
  const state = (s.finalReview ??= {});
  const source = target === 'answer' ? s.results.T4 : state.candidate?.source;
  const previous = state[target];
  if (previous && previous.rev === s.rev && previous.iteration === s.iteration && previous.source === source)
    return previous;
  const quote = s.plan.officers?.find(q => q.reading?.target === target);
  const save = (
    verdict: Reading['verdict'],
    reason: string,
    criterion?: number,
    section?: number,
    issue?: Reading['issue']
  ) => {
    const reading: Reading = {
      target,
      source: source ?? '',
      rev: s.rev,
      iteration: s.iteration,
      verdict,
      reason,
      criterion,
      section,
      issue
    };
    state[target] = reading;
    runtime.record(s, 'final_review', targetName(target) + 'の最終査読　' + reason, {
      task: quote?.task,
      role: quote?.role,
      instance: quote?.reading?.instance,
      reading
    });
    return reading;
  };
  const job = quote?.reading && readingJob(s.plan.catalog, quote.role, quote.reading, quote.calls[0].model);
  if (
    !job ||
    !quote ||
    job.ceiling > quote.ceiling ||
    JSON.stringify(publicJob(job).calls) !== JSON.stringify(quote.calls)
  )
    return save('unavailable', '確認済みのモデル条件と一致しません');
  const inputs = material(runtime, s, target);
  if (!source || !inputs || inputs.bytes > (job.contextBytes ?? 0))
    return save('unavailable', '対象の全文と受入条件を許可された範囲で確認できません');
  if (s.cost + s.reserved + job.ceiling > workBudget(s) || timedOut(s))
    return save('unavailable', '残予算または時間が不足しています');
  await consultModel(runtime, s, job, inputs.context, data => {
    const {criterion, section} = data;
    const result = data.result as keyof typeof reasons;
    if (
      typeof criterion !== 'number' ||
      typeof section !== 'number' ||
      criterion < 0 ||
      criterion > inputs.context.criteria.length ||
      section < 0 ||
      section > inputs.sections ||
      (result === 'clear' && (criterion || section))
    )
      throw Error('指摘の位置が不正です。');
    const reason =
      (criterion ? '条件' + criterion + ' ' : '') + (section ? '第' + section + '節 ' : '') + reasons[result];
    save(
      result === 'clear' ? 'clear' : result === 'uncertain' ? 'unavailable' : 'revise',
      reason,
      criterion,
      section,
      result === 'clear' || result === 'uncertain' ? undefined : result
    );
  });
  if (s.status === 'blocked' || s.status === 'cancelled') return;
  return state[target] ?? save('unavailable', '査読結果を確認できません');
}

function stop(runtime: Runtime, s: Run, reason: string, limit = false): undefined {
  s.status = limit ? 'limit' : 'failed';
  runtime.record(s, limit ? 'limit' : 'error', reason + '。最終査読が完了していないため確定しません。');
}

// One correction at most across both documents. The producer changes the
// answer via the normal repair graph, including T5. A report-only correction
// is not a new answer version and may never re-dispatch a production task.
export async function reviewDelivery(runtime: Runtime, s: Run): Promise<Check | undefined> {
  const {iterations} = s.plan.config;
  const state = (s.finalReview ??= {});
  if (state.awaitingResult) return stop(runtime, s, '精算済みの結果を復旧できないため再送しません');
  const published = s.officerNotes?.Reporter;
  if (
    published?.document &&
    published.rev === s.rev &&
    published.iteration === s.iteration &&
    state.answer?.verdict === 'clear' &&
    state.answer.source === s.results.T4 &&
    state.report?.verdict === 'clear'
  )
    return;
  for (const target of ['answer', 'report'] as const) {
    if (target === 'report') await consultOfficer(runtime, s, 'Reporter');
    if (s.status !== 'running') return;
    const result = await read(runtime, s, target);
    if (!result || s.status !== 'running') return;
    if (timedOut(s)) return stop(runtime, s, '時間上限です', true);
    if (result.verdict === 'clear') continue;
    if (result.verdict === 'unavailable') return stop(runtime, s, result.reason);
    if (state.correction) return stop(runtime, s, '修正後も指摘があります');
    if (iterations !== null && nextIteration(s) > iterations) return stop(runtime, s, '反復上限です', true);
    if (target === 'answer') {
      // Only the original writer sees the unmasked source. Re-integrate
      // from that stage for source errors, otherwise return to the editor.
      const writer = result.issue === 'evidence';
      return {
        ok: false,
        target: writer ? 'T2' : 'T4',
        name: '回答の最終査読　' + result.reason + '。原依頼と条件を照合して修正してください。'
      };
    }
    const required = (s.plan.officers ?? [])
      .filter(o => o.reading?.target === 'report' || (!o.reading && o.role === 'Reporter'))
      .reduce((n, q) => n + q.ceiling, 0);
    if (s.cost + s.reserved + required > workBudget(s))
      return stop(runtime, s, '報告書の修正と再査読の予算が不足しています', true);
    state.correction = result;
    delete state.candidate;
    delete state.report;
    runtime.record(s, 'report_retry', '報告書だけを修正し、再査読します。' + result.reason, {
      role: 'Reporter',
      task: 'REPORTER',
      cap: required
    });
    return;
  }
  const candidate = state.candidate!;
  (s.officerNotes ??= {}).Reporter = candidate;
  delete state.candidate;
  runtime.record(s, 'role_opinion', candidate.note, {
    role: 'Reporter',
    agent: 'reporter',
    task: 'REPORTER',
    opinion: candidate
  });
  return;
}
