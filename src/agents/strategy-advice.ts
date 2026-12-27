import {randomUUID} from 'node:crypto';
import type {Assessment, Forecast, MissionInput, Plan} from '../contracts/index.ts';
import {taxonomy} from '../fleet/taxonomy.ts';
import {languageJob, line} from '../models/language.ts';
import {maxBudget} from '../planning/budget.ts';
import {missionParts} from '../planning/mission.ts';
import {timeEstimate, difficultyLevels} from '../shared/time.ts';
import {consult, draftScope, planKey} from '../runtime/consultations.ts';
import type {Runtime} from '../runtime/runtime.ts';

// Compare complete, runnable allocations first. A model may select only a
// registered organization. It cannot add searches, permissions or spending.
export function estimateWithLanguage(runtime: Runtime, input: MissionInput): Promise<Plan>;
export function estimateWithLanguage(
  runtime: Runtime,
  input: MissionInput,
  cancelled: (() => boolean) | undefined
): Promise<Plan | undefined>;
export async function estimateWithLanguage(
  runtime: Runtime,
  input: MissionInput,
  cancelled?: () => boolean
): Promise<Plan | undefined> {
  input = {draftId: randomUUID(), languageRoles: true, ...input};
  const p = await runtime.estimate(input, cancelled);
  if (!p) return;
  if (input.estimateId) return {...p, estimateId: input.estimateId, draftId: input.draftId};
  const local = (reason: string) => ({...p, estimateNotice: reason, draftId: input.draftId});
  if (!p.catalog.live || !p.budgetEstimate || p.issues.length) return local('');
  const scope = draftScope(input.draftId);
  if (!scope) throw Error('推定対象の識別子を確認してください。');
  const limit = input.budget ?? maxBudget;
  const spent = p.config.planning?.spent ?? 0;
  const fixed = p.config.strategy !== 'auto' || p.explicitStrategy || p.config.mode === 'single';
  const rows: Forecast[] = p.comparison?.rows ?? [
    {
      strategy: p.resolved,
      initial: p.budgetEstimate.initial,
      retry: p.budgetEstimate.retry,
      searches: p.searches,
      expected: p.estimate
    }
  ];
  const candidates = rows.filter(
    r =>
      !r.issue &&
      r.searches === p.searches &&
      (!fixed || r.strategy === p.resolved) &&
      (r.strategy === p.resolved || (r.expected ?? Infinity) <= limit) &&
      !(r.strategy === 'single' && p.delivery?.reviewers?.length)
  );
  if (!candidates.length) return local('実行条件を満たす候補を端末内で確認してください。');
  const request = line(missionParts(p.config.mission).instruction, 1600);
  const context = {
    mission: request,
    goal: p.delivery.name,
    attachments: p.attachments.map(({kind, size}) => ({kind, size})),
    firstChoice: p.resolved,
    iterations: p.config.iterations ?? '予算と時間内で自動',
    manualSeconds: input.seconds,
    unit: 'USD × 0.000001',
    manualLimit: input.budget,
    candidates: candidates.map(({strategy, agents, parallel, batches, searches, initial, retry, expected}) => ({
      strategy,
      definition: taxonomy.structures[strategy].definition,
      allowJoins: strategy !== 'single' && input.allowJoins !== false,
      agents,
      parallel,
      batches,
      searches,
      initial,
      retry,
      expected
    }))
  };
  const job = languageJob(p.catalog, {
    task: 'ESTIMATE',
    role: 'Manager',
    request,
    context,
    skill: 'reasoning',
    limit: 2000,
    model: p.config.model,
    decisions: p.config.decisions,
    available: limit - spent - p.estimate,
    instruction:
      '命題の達成条件、分業と依存関係、検証の独立性、失敗時の修正負担を比較し、最適な strategy を選びます。' +
      'allowJoins が false の編成では役割の途中参加はできません。明示条件を優先し、編成の選択理由を reason に書いてください。初回予約 initial とは別に、修正費 retry に掛ける割合 repairPercent を選びます。' +
      '通常は100、要件の曖昧さや統合リスクに応じて引き上げます。budgetReason には根拠を書き、金額はコードで計算するので書かないでください。' +
      '命題の難易度 difficulty を routine(軽い)、standard(標準)、complex(複雑)、advanced(高度)から選びます。' +
      '添付の規模、検索、最長の依存経路、並列処理、目標到達のための反復、試験と報告を含むフリート全体の実所要時間を workMinutes に1〜720の整数で見積もります。' +
      '並列の作業時間は重複加算しません。余裕は別に計算します。timeReason には命題に即した難易度と所要時間の根拠を短く記載してください。',
    properties: {
      strategy: {type: 'string', enum: candidates.map(c => c.strategy)},
      difficulty: {type: 'string', enum: [...difficultyLevels]},
      workMinutes: {type: 'integer'},
      timeReason: {type: 'string'},
      repairPercent: {type: 'integer', enum: p.budgetEstimate.retry ? [100, 125, 150, 175, 200] : [100]},
      reason: {type: 'string'},
      budgetReason: {type: 'string'}
    }
  });
  if (!job) return local('利用できるモデルまたは残予算が不足するため、端末内で推定しました。');
  const result = await consult<Assessment>(runtime, {
    scope,
    job,
    limit,
    requestId: input.requestId,
    key: planKey(input),
    kind: 'estimate',
    interpret(data) {
      const reason = line(data.reason),
        budgetReason = line(data.budgetReason);
      if (!reason || !budgetReason || /https?:\/\//i.test(reason + budgetReason))
        throw Error('推定理由を確認できません。');
      if (typeof data.strategy !== 'string' || typeof data.repairPercent !== 'number')
        throw Error('推定結果が不正です。');
      const time = timeEstimate(data.difficulty, data.workMinutes, line(data.timeReason));
      return {
        strategy: data.strategy,
        repairPercent: data.repairPercent,
        reason,
        budgetReason,
        ...(time ? {time} : {})
      };
    }
  });
  if (result.unknown) throw Object.assign(Error(result.bill.fallback), {status: 409});
  const updated = await runtime.estimate({...input, estimateId: result.id}, cancelled);
  if (updated) return {...updated, draftId: input.draftId, estimateId: result.id};
  return undefined;
}
