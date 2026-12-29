import {computationInput, computationRequest, dynamicDelivery} from '../tools/computation/planning.ts';
import {sourceTable} from '../tools/computation/result.ts';
import {summarizeTables} from '../tools/computation/tabular.ts';
import type {Catalog, Configuration, PlanOptions, Proposal} from '../contracts/index.ts';
import {classifyMission, generationModels, noGenerationModels, taxonomy} from '../fleet/taxonomy.ts';
import {decisionsEnabled} from '../models/agent-models.ts';
import {maxBudget} from './budget.ts';
import {deliveryFor} from './deliverables.ts';
import {missingInput, missionLimit, missionParts} from './mission.ts';
import {maxSeconds} from '../shared/time.ts';

export const sample = '一般的なタスク管理ツールを作成してください。';

// An explicit cap stays binding on replans, including legacy runs without
// the autoIterations flag. An automatic plan has no fixed repair count.
export const savedOptions = (c: Partial<Configuration>, resolved?: string) => ({
  ...c,
  keepSingle: resolved === 'single',
  dynamicTools: c.dynamicTools === true,
  agentTools: c.agentTools === true,
  assessFleet: c.assessFleet === true,
  decisions: decisionsEnabled(c),
  iterations: c.autoIterations ? undefined : c.iterations
});

function normalize(options: PlanOptions, catalog: Catalog) {
  const {
    mission = sample,
    strategy = 'auto',
    mode = 'fleet',
    seconds: timeLimit = options.planning?.assessment?.time?.seconds ?? taxonomy.roles.Observer.budget.defaultSeconds,
    fault = !catalog.live,
    model = ''
  } = options;
  const iterations = options.autoIterations === true && options.iterations === null ? undefined : options.iterations;
  const {budget: limit, budgetMode = limit === undefined ? 'auto' : 'manual'} = options;
  if (typeof mission === 'string' && mission.length > missionLimit)
    throw Error('命題は ' + missionLimit + ' 文字以内です。長い原文はテキストファイルで添付してください。');
  if (catalog.live && model && !generationModels(catalog).some(m => m.id === model))
    throw Error('指定されたモデルはこのキーの System 2 の生成候補にありません。');
  if (
    typeof mission !== 'string' ||
    !mission.trim() ||
    typeof model !== 'string' ||
    (model && !catalog.models.some(m => m.id === model)) ||
    typeof strategy !== 'string' ||
    (strategy !== 'auto' && !Object.hasOwn(taxonomy.structures, strategy)) ||
    !['fleet', 'uniform', 'single'].includes(mode) ||
    typeof fault !== 'boolean' ||
    (options.finalReview !== undefined && !['independent', 'self'].includes(options.finalReview)) ||
    (options.allowJoins !== undefined && typeof options.allowJoins !== 'boolean') ||
    (options.searchTopic !== undefined &&
      (typeof options.searchTopic !== 'string' ||
        !/[\p{L}\p{N}]/u.test(options.searchTopic) ||
        options.searchTopic.length > 240 ||
        !/^[\p{L}\p{N}\p{M} -]+$/u.test(options.searchTopic))) ||
    !['auto', 'manual'].includes(budgetMode) ||
    (budgetMode === 'manual' && limit === undefined) ||
    (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0 || limit > maxBudget)) ||
    (iterations !== undefined &&
      (iterations === null || !Number.isSafeInteger(iterations) || iterations < 1 || iterations > 6)) ||
    !Number.isSafeInteger(timeLimit) ||
    timeLimit < 1 ||
    timeLimit > maxSeconds
  )
    throw new Error('命題・実行条件が不正です');
  const {attachments = [], instructions = []} = options;

  return {mission, strategy, mode, timeLimit, fault, model, iterations, limit, budgetMode, attachments, instructions};
}

// An explicit lookup still respects instructions to use only local material.
// This additional check is confined to the command-line opt-in.
function excludesPublicSources(mission: string) {
  const brief = missionParts(mission).instruction.normalize('NFKC').replace(/\s+/g, ' ');
  return (
    /\b(?:(?:work|stay|remain|answer|respond|operate) offline|offline only|(?:no|without|never|do not|don['’]t) (?:use |access |consult |search |go )?(?:the )?(?:internet|web|online|external (?:sources?|data|references?)|outside sources?))\b/i.test(
      brief
    ) ||
    /\b(?:only (?:use |using )?|(?:use|using) only )(?:the )?(?:attached|supplied|provided|local|given)\b/i.test(
      brief
    ) ||
    /(?:提供|添付|手元|指定)(?:した|された|の)?(?:テキスト|本文|原文|ファイル|資料|データ)(?:だけ|のみ)|(?:インターネット|外部)(?:を|の利用は?|には?)?(?:禁止|使わず|利用せず|接続せず|使用しない)/.test(
      brief
    )
  );
}

export type MissionScope = ReturnType<typeof resolveMission>;

// Resolve requirements and permission limits before choosing executors or models.
export function resolveMission(options: PlanOptions, catalog: Catalog, proposal: Proposal) {
  const settings = normalize(options, catalog);
  const {mission, strategy, mode, limit, fault, attachments} = settings;
  const referenceText = attachments
    .filter(f => f.kind === 'text')
    .map(f => f.text)
    .join('\n');
  const classification = classifyMission(mission, proposal, referenceText);
  const {features, sync, explicitStrategy} = classification;
  // A Manager recommendation is quoted separately. It never changes the
  // user's mission text or turns a document into a research-only job.
  const conflict = !!options.searchTopic && (classification.researchProhibited || excludesPublicSources(mission));
  const explicit = !!options.searchTopic && !conflict && !classification.webSearch;
  const requested =
    !explicit &&
    options.managerResearch &&
    classification.researchAllowed &&
    !classification.webSearch &&
    options.allowJoins !== false &&
    !options.keepSingle &&
    mode !== 'single' &&
    strategy !== 'single';
  const webSearch = classification.webSearch || !!requested || !!explicit;
  const researchers = requested || explicit ? 1 : classification.researchers;
  const perspectives = explicit
    ? [taxonomy.instances.researcher.perspectives[0].name]
    : requested
      ? [options.managerResearch!]
      : classification.perspectives;
  const researchReason = explicit
    ? '利用者が指定した1回の検索で、公開資料を確認します。'
    : requested
      ? 'Manager が不足を指摘した公開情報の根拠を Researcher が確認します。'
      : classification.researchReason;
  const {planning} = options;
  const assessment = planning?.assessment;
  const keepSingle = options.keepSingle && strategy === 'auto';
  const suggestedStrategy = keepSingle
    ? 'single'
    : explicitStrategy || assessment?.strategy || classification.suggestedStrategy;
  const inputs = computationRequest(classification, mission, attachments, proposal.metric);
  const initial = deliveryFor(classification, inputs, catalog.live, proposal);
  const dynamicTools = !!(catalog.live && limit !== 0 && options.dynamicTools !== false);
  // Keep the same quote when the user changes only the budget, including
  // a zero-cost preview. Actual execution still requires an approved cap.
  const agentTools = !!catalog.live && options.dynamicTools !== false && options.agentTools !== false;
  const delivery = dynamicTools ? dynamicDelivery(initial, inputs) : initial;
  const assisted = !!(
    delivery.goals &&
    catalog.live &&
    limit !== 0 &&
    (options.languageRoles === true ||
      delivery.dynamic ||
      delivery.metric ||
      webSearch ||
      /考察|解釈|[Aa][Ii]による評価/.test(classification.request) ||
      (!features.skipReviews?.includes('Reviewer') && /査読/.test(classification.request)))
  );
  const local = !!delivery.goals && !webSearch && !assisted;
  const category = delivery.goals ? ['mission.compute'] : classification.category;
  const autoReason =
    keepSingle && assessment?.strategy !== 'single'
      ? '開始時の単一構成を維持し、総合担当が順番に進めます。'
      : (assessment?.reason ??
        (delivery.goals && suggestedStrategy === 'hierarchical'
          ? '必要な成果物から作業を分解し、登録能力と権限に合う担当に委譲します。検証担当が入力と結果を照合します。'
          : classification.reason));
  const researchOnly = delivery.format === 'research',
    writing = delivery.format === 'text';
  const limits = taxonomy.instances.researcher;
  const countAllowed =
    !webSearch || (researchers >= limits.min && researchers <= limits.max && researchers === perspectives.length);
  const resolved = mode === 'single' ? 'single' : strategy === 'auto' ? suggestedStrategy : strategy;
  const single = resolved === 'single';
  const allowJoins = !single && options.allowJoins !== false;
  if (assisted) {
    delivery.assisted = true;
    delivery.reviewers = single
      ? []
      : ['Reviewer', 'UserReviewer'].filter(role => !features.skipReviews?.includes(role));
    delivery.notice += ' モデルには命題、担当への指示、集計値、所見を渡します。表の個別行は送信しません。';
  }
  const reason =
    mode === 'single'
      ? '比較のため、1個体が順次実行します。'
      : strategy !== 'auto'
        ? taxonomy.structures[resolved].definition
        : autoReason;
  const issues: string[] = [];
  if (conflict || (options.searchTopic && researchers !== 1))
    issues.push('検索1回の指定と命題の調査条件が一致しません。');
  if (!local && catalog.discovery?.error) issues.push(catalog.discovery.error);
  else if (!local && catalog.live && !generationModels(catalog).length) issues.push(noGenerationModels);
  if (!local && catalog.live && fault) issues.push('実モデルでは障害注入をオフにしてください');
  const external = !proposal.prepare && (classification.external || (sync && classification.artifactRequested));
  if (external) issues.push('外部通信・認証・同期は許可範囲外です。メールの下書きや手順書の作成は指定できます。');
  const missing = missingInput(mission, attachments, webSearch);
  if (missing) issues.push(missing);
  else if (inputs.missing)
    issues.push('指定したデータセットが見つかりません。表を添付するか、ローカルの登録を確認してください。');
  function checkInput(read: () => unknown) {
    try {
      read();
    } catch (error) {
      issues.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (delivery.convert) checkInput(() => sourceTable(attachments, mission));
  if (delivery.kind === 'analysis') checkInput(() => summarizeTables(attachments, mission));
  if (delivery.goals) checkInput(() => computationInput(delivery, mission, attachments));
  if (!countAllowed) issues.push('Researcher は ' + limits.min + ' ～ ' + limits.max + ' 個体で指定してください');
  if (researchOnly && attachments.length)
    issues.push('Web 調査単独では添付を検索に送りません。調べる内容を命題欄に入力してください');
  const supported = !external && countAllowed;

  return {
    options,
    settings,
    classification,
    delivery,
    dynamicTools,
    agentTools,
    local,
    category,
    research: {requested, webSearch, researchers, perspectives, researchReason, countAllowed},
    strategy: {resolved, single, allowJoins, reason, suggestedStrategy, autoReason},
    supported,
    researchOnly,
    writing,
    issues
  };
}
