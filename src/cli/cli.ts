import {mkdirSync, writeFileSync} from 'node:fs';
import {estimateWithLanguage} from '../agents/strategy-advice.ts';
import type {MissionInput} from '../contracts/index.ts';
import {generationModels, noGenerationModels} from '../fleet/taxonomy.ts';
import {loadProvider} from '../models/provider.ts';
import {clean, prepareAttachments} from '../planning/attachments.ts';
import {plan} from '../planning/planner.ts';
import {exportSnapshot, writeReport} from '../reporting/report-files.ts';
import {resumeReview} from '../runtime/replan.ts';
import {Runtime} from '../runtime/runtime.ts';
import {type ComparisonResult, runSummary, summarizeComparison, trialConditions} from './compare.ts';
import {updateModels} from './model-updates.ts';
import {parseCommand} from './options.ts';
import {resumeMission, showPlan, showQuote} from './presentation.ts';

const {
  cmd,
  update,
  dryRun,
  mission,
  resumeId,
  approval,
  pdf,
  preview,
  allowJoins,
  searchTopic,
  finalReview,
  auto,
  resuming,
  quoting,
  live,
  mock,
  strategy,
  budget,
  iterations,
  seconds,
  attachments
} = parseCommand(process.argv.slice(2));

if (cmd === 'models') {
  const {catalog} = await loadProvider();
  if (!catalog.live) throw Error('OpenAI API キーが未設定です。task key:set で登録してください。');
  if (catalog.discovery?.error) throw Error(catalog.discovery.error);
  const generators = generationModels(catalog);
  console.log(
    '接続先',
    catalog.source,
    '取得',
    catalog.discovery?.count ?? '手動設定',
    'System 2 候補',
    generators.length
  );
  if (!generators.length) console.log(noGenerationModels);
  console.table(
    generators.map(({id, quality, input, cached, output, context, skills, systems, efforts, decisions}) => ({
      id,
      quality,
      input,
      cached,
      output,
      context,
      systems: systems?.join(', '),
      decisions: !!decisions,
      efforts: efforts?.join(', '),
      skills: skills?.join(', ')
    }))
  );
  if (catalog.discovery)
    console.log(
      '選択対象外',
      catalog.discovery.groups,
      'このキーで取得できなかった登録モデル',
      catalog.discovery.excluded
    );
  try {
    await updateModels(
      catalog.models.map(m => m.id),
      update,
      dryRun
    );
  } catch (error) {
    console.error(
      'openai.json は更新していません。',
      error instanceof Error ? error.message : '公式資料の取得に失敗しました。'
    );
    process.exitCode = 1;
  }
  process.exit();
}
const offline =
  auto &&
  plan({mission: clean(mission), strategy, searchTopic, budget, attachments: prepareAttachments(attachments)}).local;
const local = offline && (budget === 0 || mock);
const provider = !local && !quoting && (live || (preview && !mock)) ? await loadProvider() : undefined;
if (live && !quoting && !offline && !provider?.complete)
  throw Error('実モデルが未設定です。検証には task demo を使用できます');
// A plan is generated once. Execution reuses the result and its charges.
async function estimateForCli(runtime: Runtime, options: MissionInput) {
  const p = await estimateWithLanguage(runtime, options);
  if (!p) throw Error('実行前の見積もりを取得できませんでした。');
  return {
    p,
    options: {
      ...options,
      draftId: p.draftId,
      estimateId: p.estimateId,
      budget: p.config.budget,
      budgetMode: p.config.budgetMode
    }
  };
}
if (preview) {
  const r = new Runtime({dir: ':memory:', provider});
  try {
    const options = {
      mission,
      strategy,
      budget,
      iterations,
      seconds,
      attachments,
      allowJoins,
      searchTopic,
      finalReview,
      languageRoles: true
    };
    const {p} = await estimateForCli(r, options);
    console.log(
      p.config.planning
        ? '実モデルで推定しました。'
        : p.local
          ? 'ローカル処理・実行前'
          : p.catalog.live
            ? '実モデル単価・推論なし'
            : 'モック単価・推論なし'
    );
    showPlan(p, iterations);
    const [selected] = p.comparison?.rows ?? [];
    if (selected && p.comparison) {
      console.log('推定の根拠', p.comparison.rows.length, '構造を比較');
      if (
        selected.expected != null &&
        selected.initial != null &&
        selected.retry != null &&
        selected.recommended != null
      )
        console.log(
          '初回推定',
          selected.expected / 1e6,
          'USD · 初回予約',
          selected.initial / 1e6,
          'USD · 修正の余裕',
          selected.retry / 1e6,
          'USD · 推奨上限',
          selected.recommended / 1e6,
          'USD'
        );
      if (!selected.issue) console.log('初期の分担', selected.batches, '段階 · 最大並列', selected.parallel, '個体');
    }
    if (p.issues.length) console.log('保留', p.issues.join(' / '));
  } finally {
    r.close();
  }
  process.exit(0);
}
async function saveResult(runtime: Runtime, id: string, mode: string, estimated: boolean, show: boolean) {
  const state = await runtime.wait(id);
  const quote = resumeReview(runtime, state);
  const audit = runtime.read(id);
  if (show) showPlan(state.plan, iterations);
  for (const e of audit.events.filter(e =>
    [
      'effort_change',
      'role_joined',
      'join_declined',
      'fleet_assessment',
      'budget_intervention',
      'quality_result',
      'quality_skipped',
      'role_opinion',
      'final_review',
      'report_retry',
      'role_skipped',
      'experiment',
      'experiment_stop',
      'tool_error',
      'tool_result',
      'coordination'
    ].includes(e.type)
  ))
    console.log('反復 ' + (e.quality?.iteration ?? e.iteration), 'E' + e.seq, e.text);
  for (const row of state.report?.brief?.ratings ?? [])
    console.log('模擬評価', row.aspect, row.score + ' 点', row.evidence);
  const peaks: Record<string, number> = {};
  for (const event of audit.events)
    for (const c of event.changes ?? []) peaks[c.role] = Math.max(peaks[c.role] ?? 0, c.to);
  console.log(
    '最大同時稼働数',
    Object.entries(peaks)
      .map(([role, n]) => role + ' ×' + n)
      .join(' / ')
  );
  const folder = 'output/' + id;
  mkdirSync(folder, {recursive: true});
  writeFileSync(folder + '/audit.json', JSON.stringify(audit, null, 2));
  const files = state.status === 'completed' ? runtime.files(id, state.rev, state.iteration) : {};
  if (state.status === 'completed') {
    for (const [name, body] of Object.entries(files)) writeFileSync(folder + '/' + name, body);
    if (state.plan.delivery?.goals) console.log(JSON.parse(String(files['answer.json'])).summary);
  } else if (quote?.manager) showQuote(id, quote);
  else process.exitCode = 1;
  if (state.report) {
    const snapshot = exportSnapshot(runtime.db, id);
    if (!snapshot) throw Error('実行レポートがありません。');
    await writeReport(folder, snapshot, {pdf, relative: true});
    console.log('Reporter', state.report.summary, folder + '/report.md', pdf ? folder + '/report.pdf' : '');
  }
  const run = runSummary({state, events: audit.events});
  const result = cmd === 'compare' ? {id, mode, ...trialConditions(audit), ...run} : undefined;
  console.log(
    folder,
    run.status,
    audit.events.at(-1)?.text,
    run.checks + '/' + run.total,
    run.ms + 'ms',
    run.cost / 1e6 + ' USD'
  );
  if (estimated)
    console.log(
      state.reserved ? '未精算額' : '残予算',
      (state.reserved || state.plan.config.budget - state.cost) / 1e6,
      'USD',
      state.plan.catalog.live ? '(使用量と登録単価による推計)' : '(模擬)'
    );
  return result;
}

const runtime = new Runtime({dir: '.friday/cli', provider, metrics: '.friday/observations.sqlite', recover: !resuming});
const modes = cmd === 'compare' ? ['single', 'uniform', 'fleet'] : ['fleet'];
const repeats = cmd === 'compare' ? 2 : 1;
const results: ComparisonResult[] = [];
try {
  if (quoting && resumeId) resumeMission(runtime, resumeId);
  else
    for (const mode of modes) {
      for (let i = 0; i < repeats; i++) {
        await provider?.refresh?.();
        const useEstimate = auto || (cmd === 'demo' && !live);
        let options: MissionInput = useEstimate
          ? {
              mission,
              strategy,
              budget,
              iterations,
              seconds,
              attachments,
              allowJoins,
              searchTopic,
              finalReview,
              languageRoles: true
            }
          : {
              mode,
              mission,
              strategy,
              attachments,
              allowJoins,
              live,
              languageRoles: true,
              fault: !live,
              budget: live ? 30000 : 50000,
              iterations: live ? 1 : 3
            };
        if (cmd === 'mission' && provider?.complete) options = (await estimateForCli(runtime, options)).options;
        const id = resumeId ? resumeMission(runtime, resumeId, approval) : runtime.start(options);
        if (useEstimate) showPlan(runtime.state(id).plan, iterations);
        const run = await saveResult(runtime, id, mode, useEstimate, live && !useEstimate);
        if (run) results.push(run);
      }
    }
  if (cmd === 'compare') {
    const {interpretation, ...summary} = summarizeComparison(results);
    console.log(interpretation);
    console.table(summary.report);
    writeFileSync('output/compare-' + results[0].id + '.json', JSON.stringify({mission, live, ...summary}, null, 2));
  }
} finally {
  runtime.close();
}
