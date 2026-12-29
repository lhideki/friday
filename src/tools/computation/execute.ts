import {isDeepStrictEqual as same} from 'node:util';
import {Worker} from 'node:worker_threads';
import {methodEvidence} from '../web-search.ts';
import type {
  Answer,
  Attachment,
  Calculation,
  CalculationSpec,
  Check,
  Files,
  MeasurementJob,
  Objective,
  Plan,
  PredictionData,
  PredictionJob,
  Program,
  Propose,
  Table,
  Task,
  ToolProposal,
  ToolRecord
} from '../../contracts/index.ts';
import {isRecord} from '../../shared/guards.ts';
import {answerMarkdown} from '../../workflows/writing.ts';
import {aggregateContext, checkAggregate} from './aggregate-check.ts';
import {computeInsights, insightSections} from './insights.ts';
import {tables} from './measurements.ts';
import {computationInput, operations} from './planning.ts';
import {json} from './prediction/experiment.ts';
import {predictionChecks, predictionReport} from './prediction/report.ts';
import {comparePrograms, predictProgram} from './prediction/tool-experiment.ts';
import {readReview} from './review.ts';
import {checkTable} from './result-table.ts';
import {csvFor, readTable} from './tabular.ts';
import {failure, isToolError, runShell, toolProgram} from '../shell/sandbox.ts';

function requirePrediction(data: Calculation | PredictionData): PredictionData {
  if (!('labeled' in data)) throw Error('予測用のデータがありません。');
  return data;
}

function proposal(value: unknown): ToolProposal | undefined {
  if (!isRecord(value)) return;
  if (typeof value.rejected === 'string') return {rejected: value.rejected};
  const {name, hypothesis, command, hash} = value;
  const program = toolProgram({name, hypothesis, command});
  if (program.hash !== hash) throw failure('mismatch');
  return program;
}

// CPU-bound work runs without provider credentials. Both worker entry
// points are fixed here. A mission or model can never supply source code.
function compute(workerData: MeasurementJob, signal: AbortSignal, record: ToolRecord): Promise<Table>;
function compute(workerData: PredictionJob, signal: AbortSignal, record: ToolRecord): Promise<Files>;
function compute(
  workerData: MeasurementJob | PredictionJob,
  signal: AbortSignal,
  record: ToolRecord
): Promise<Table | Files> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const entry = Object.hasOwn(tables, workerData.stage) ? './workers/measurement.ts' : './workers/prediction.ts';
    const worker = new Worker(new URL(entry, import.meta.url), {
      workerData,
      env: {},
      execArgv: [],
      resourceLimits: {maxOldGenerationSizeMb: 128}
    });
    const abort = () => {
      worker.terminate();
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, {once: true});
    const thread = worker.threadId,
      start = Date.now();
    worker.on('message', value => {
      if (signal.aborted) return;
      if (value.trial) {
        record?.({trial: value.trial});
        return;
      }
      record?.({thread, start, end: Date.now()});
      resolve(value);
    });
    worker.once('error', reject);
    worker.once('exit', () => {
      signal.removeEventListener('abort', abort);
      reject(Error('計算が中断されました。'));
    });
  });
}

const sum = (rows: string[][], i: number) => rows.reduce((n, row) => n + Number(row[i]), 0);
const descriptions: Record<string, {title: string; note: string; summary: (rows: string[][]) => string}> = {
  'cap.measure': {
    title: '文章の計測',
    note: '改行を含む Unicode コードポイントを数え、末尾の改行後も1行とします。',
    summary: rows =>
      rows.length +
      ' 件の入力で合計 ' +
      sum(rows, 1) +
      ' 文字、空白を除くと ' +
      sum(rows, 2) +
      ' 文字、' +
      sum(rows, 3) +
      ' 行です。'
  },
  'cap.frequency': {
    title: '語の出現頻度',
    note: '表は上位20語までです。全件は frequency.csv で確認できます。和文の分かち書きと英字の小文字化を行いました。',
    summary: rows =>
      '合計 ' +
      sum(rows, 1) +
      ' 語、異なる語は ' +
      rows.length +
      ' 種類です。' +
      (rows.length ? '最も多い語の一つは「' + rows[0][0] + '」で ' + rows[0][1] + ' 回です。' : '')
  },
  'cap.profile': {
    title: '列ごとのデータ品質',
    note: '空白だけの項目も空欄とし、種類数から除いています。全列は profile.csv で確認できます。',
    summary: rows =>
      new Set(rows.map(r => r[0])).size +
      ' 件の表で延べ ' +
      rows.length +
      ' 列を調べました。空欄は合計 ' +
      sum(rows, 3) +
      ' 個です。'
  }
};

function compose(plan: Plan, files: Files, decision: unknown, modernMarkdown = true): Files {
  const reports: Answer[] = (plan.delivery.goals ?? []).map((name): Answer => {
    if (name === 'metrics.json') return predictionReport(JSON.parse(files[name]));
    if (plan.delivery.dynamic && name === 'result.csv') {
      const {columns, rows} = readTable({name, text: files[name]});
      const {name: title, hypothesis, toolId} = JSON.parse(files['tool.json']);
      const result = plan.delivery.resultTable && checkTable(plan.delivery.resultTable, {columns, rows});
      return {
        title,
        comparison: result?.comparison,
        summary:
          (toolId ? '検査済みの共有ツール「' : '生成した処理「') +
          title +
          '」を隔離シェルで実行し、' +
          rows.length +
          ' 行の結果を得ました。',
        sections: [{heading: '計算の方法', body: hypothesis, topic: 'method'}],
        table: {
          title,
          columns,
          rows: rows.slice(0, 20),
          note: toolId
            ? '全行は result.csv、使用した版の情報は tool.json にあります。'
            : '全行は result.csv、生成した処理は tool.json にあります。'
        }
      };
    }
    const cap = operations.find(op => op.files.includes(name))?.cap;
    if (!cap || !descriptions[cap]) throw Error('集計処理の定義がありません。');
    const {title, note, summary} = descriptions[cap];
    const {columns, rows} = readTable({name, text: files[name]}, {allowEmpty: name === 'frequency.csv'});
    const comparison =
      cap === 'cap.frequency' && rows.length
        ? {
            title: '出現回数の多い語(上位10語まで)',
            items: rows.slice(0, 10).map(([name, n]) => ({name, value: Number(n)}))
          }
        : undefined;
    return {
      title,
      summary: summary(rows),
      sections: [{heading: title, body: summary(rows) + note}],
      table: {title, columns, rows: rows.slice(0, 20), note},
      comparison
    };
  });
  const main = reports.find(r => r.comparison) ?? reports[0];
  const sections = reports.flatMap(r => r.sections);
  if (plan.delivery.assisted) {
    sections.push(...insightSections(plan, files));
    for (const t of plan.tasks.filter(t => t.tool === 'assess')) {
      const {note} = readReview(t.id, JSON.parse(files[t.files[0]]));
      sections.push({
        heading: t.id === 'Q1' ? '技術担当の所見(AI)' : '利用者視点の所見(AI)',
        body: note,
        topic: t.id
      });
    }
    sections.push({heading: '次の一手(AI の提案)', body: readReview('T4', decision).note, topic: 'recommendation'});
  }
  const answer: Answer = {
    ...(modernMarkdown ? {markdownVersion: 2 as const} : {}),
    title: reports.length === 1 || plan.delivery.metric ? main.title : plan.delivery.name + 'の結果',
    summary: main.summary,
    sections,
    table: main.table,
    comparison: main.comparison,
    downloads: plan.delivery.downloads
  };
  return {'answer.json': json(answer), 'answer.md': answerMarkdown(answer)};
}

function settings(plan: Plan, attachments: Attachment[], files: Files) {
  const {config, delivery} = plan;
  const data = computationInput(delivery, config.mission, attachments);
  if (!delivery.dynamic && plan.observer?.extendedSearch) data.spec.extendedSearch = true;
  if (plan.observer?.adaptiveSearch) data.spec.searchPatience = plan.observer.budgetPolicy.manualPatience;
  if (delivery.dynamic) {
    if (!plan.observer) throw Error('計算の監査方針がありません。');
    data.spec.toolAttempts =
      plan.observer?.targetTrials ||
      config.iterations ||
      (delivery.metric && plan.observer?.adaptiveSearch ? 8 : plan.observer.budgetPolicy.repairPatience + 1);
    // 探索の停止条件は Observer の実行方針です。保存・照合する入力仕様には含めません。
    data.stopOnPlateau = !plan.observer?.targetTrials;
    const research = methodEvidence(plan.tasks, files);
    if (research) data.spec.research = research;
  }
  // Deterministic local predictors use three initial candidate families.
  // The number of repairs and the search for model-written tools are separate.
  const rounds = config.iterations ?? 3;
  const spec: CalculationSpec = {...data.spec, goals: delivery.goals, rounds};
  return {data, rounds, spec};
}

async function tableOutput(data: Calculation, program: Program, signal: AbortSignal, mission: string) {
  const [output] = await runShell(program, [data.input], signal);
  if (!isRecord(output)) throw failure('table');
  const {columns, rows} = output;
  const cell = (v: unknown) => (typeof v === 'string' && v.length <= 2048 && !v.includes('\0')) || Number.isFinite(v);
  if (
    !Array.isArray(columns) ||
    !columns.length ||
    columns.length > 32 ||
    !columns.every(v => typeof v === 'string' && v.length <= 48 && v.trim() && !/[\r\n\t\0]/.test(v)) ||
    new Set(columns).size !== columns.length ||
    !Array.isArray(rows) ||
    !rows.length ||
    rows.length > 2000 ||
    !rows.every(r => Array.isArray(r) && r.length === columns.length && r.every(cell))
  )
    throw failure('table');
  const csv = csvFor({columns, rows: rows.map(row => row.map(String))}, true);
  if (data.spec.resultTable) {
    const table = readTable({name: 'result.csv', text: csv});
    const problem = checkTable(data.spec.resultTable, table).problem ?? checkAggregate(data, table, mission)?.problem;
    if (problem) throw failure(problem);
  }
  return csv;
}

type ToolLookup = (id: string) => {program: Program; record: () => void};

export async function verifyCommand(
  plan: Plan,
  files: Files,
  attachments: Attachment[],
  signal: AbortSignal,
  lookup: ToolLookup
) {
  const {name, hypothesis, command, hash, toolId} = JSON.parse(files['tool.json']);
  if (toolId && command !== undefined) return false;
  const program = toolId ? lookup(toolId).program : toolProgram({name, hypothesis, command});
  if (hash !== program.hash || program.name !== name) return false;
  const {data} = settings(plan, attachments, files);
  return (await tableOutput(data, program, signal, plan.config.mission)) === files['result.csv'];
}

export async function runTool(
  task: Task,
  plan: Plan,
  files: Files,
  attachments: Attachment[],
  signal: AbortSignal,
  decision: unknown,
  record: ToolRecord,
  propose: Propose,
  lookup: ToolLookup
): Promise<Files> {
  const stage = task.tool;
  if (!stage) throw Error('計算処理の指定がありません。');
  if (stage === 'report') return compose(plan, files, decision);
  if (stage === 'assess') return {[task.files[0]]: json(decision)};
  const {data, rounds, spec} = settings(plan, attachments, files);
  if (plan.delivery.assisted)
    spec.assignment = readReview('T1', stage === 'plan' ? decision : JSON.parse(files['spec.json']).assignment);
  if (stage === 'plan') return {'spec.json': json(spec)};
  if (!same(JSON.parse(files['spec.json']), spec)) throw Error('計算の入力が変更されました。');
  if (plan.delivery.dynamic) {
    if (stage === 'cap.fit')
      return comparePrograms(requirePrediction(data), proposal(decision), signal, record, propose);
    if (stage === 'cap.predict')
      return predictProgram(requirePrediction(data), rounds, JSON.parse(files['candidates.json']), signal);
    if (stage !== 'cap.composeTool') throw Error('未承認の処理です。');
    if (!spec.toolAttempts) throw failure('input');
    const toolId = isRecord(decision) && typeof decision.toolId === 'string' ? decision.toolId : undefined;
    const issued = toolId ? lookup(toolId) : undefined;
    let program: ToolProposal | undefined = issued?.program ?? proposal(decision);
    for (let i = 1; i <= spec.toolAttempts; i++) {
      try {
        if (!program || program.rejected !== undefined) throw failure(program?.rejected ?? 'format');
        const output = await tableOutput(data, program, signal, plan.config.mission);
        record({command: {name: program.name, hash: program.hash}});
        if (issued && program === issued.program) {
          issued.record();
          const {name, hash, hypothesis} = program;
          return {'result.csv': output, 'tool.json': json({toolId, name, hash, hypothesis})};
        }
        return {'result.csv': output, 'tool.json': json(program)};
      } catch (error) {
        if (!isToolError(error)) throw error;
        record({problem: error.toolError, attempt: i});
        if (i === spec.toolAttempts) throw error;
        const next = await propose({attempt: i + 1, problem: error.toolError});
        if (next.stop) throw error;
        program = next.program;
      }
    }
  }
  if (Object.hasOwn(tables, stage)) {
    const input = data.texts ? {texts: data.texts} : {tables: data.tables};
    const table = await compute({stage, data: input}, signal, record);
    return {[task.files[0]]: csvFor(table, true)};
  }
  if (stage === 'cap.fit') {
    const {labeled, features, spec} = requirePrediction(data);
    return compute({stage, rounds, data: {labeled, features, spec}}, signal, record);
  }
  if (stage === 'cap.predict') {
    const ranking = JSON.parse(files['candidates.json']);
    return compute({stage, rounds, data: requirePrediction(data), ranking}, signal, record);
  }
  throw Error('未登録の処理です。');
}

export function verifyTools(plan: Plan, files: Files, attachments: Attachment[]): Check[] {
  const checks: Check[] = [];
  const check = (name: string, ok: unknown, tool: string, objective?: Objective) =>
    checks.push({
      name,
      ok: !!ok,
      target: plan.tasks.find(t => t.tool === tool)?.id ?? 'T4',
      ...(objective ? {objective} : {})
    });
  try {
    const {data, rounds, spec} = settings(plan, attachments, files);
    if (plan.delivery.assisted) spec.assignment = readReview('T1', JSON.parse(files['spec.json']).assignment);
    check('入力と評価条件が実行前の計画に一致します', same(JSON.parse(files['spec.json']), spec), 'plan');
    for (const task of plan.tasks) {
      if (!task.tool || !Object.hasOwn(tables, task.tool)) continue;
      const expected = tables[task.tool](data);
      check(
        task.name + 'の結果と再計算した全行が一致します',
        csvFor(expected, true) === files[task.files[0]],
        task.tool
      );
    }
    if ('labeled' in data) predictionChecks(data, rounds, files, check);
    if (spec.resultTable) {
      const table = readTable({name: 'result.csv', text: files['result.csv']});
      const valid = !checkTable(spec.resultTable, table).problem;
      check('計算結果の列と作図条件が指定に一致します', valid, 'cap.composeTool');
      const audit = valid ? checkAggregate(data, table, plan.config.mission) : undefined;
      if (audit) {
        const {groups, columns, problem} = audit;
        check('入力表から組別に独立検算します', !problem, 'cap.composeTool');
        checks.at(-1)!.recalculation = {groups, columns};
      } else if (aggregateContext(plan.config.mission, spec.resultTable)?.quotesOmitted) {
        checks.at(-1)!.calculationQuotesOmitted = true;
      }
    }
    const savedAnswer: Answer = JSON.parse(files['answer.json']);
    const sections = savedAnswer.sections;
    const proposal = plan.delivery.assisted ? {note: sections.at(-1)?.body} : undefined;
    const expected = compose(plan, files, proposal, savedAnswer.markdownVersion === 2);
    check(
      'レポートの数値、表、グラフと保存ファイルが計算結果に一致します',
      Object.keys(expected).every(f => files[f] === expected[f]) && plan.delivery.downloads?.every(d => files[d.file]),
      'report'
    );
    if (plan.delivery.assisted && checks.every(c => c.ok)) {
      const opportunities = computeInsights(plan, files).filter(item => !plan.improvements?.includes(item.topic));
      if (opportunities.length)
        checks.at(-1)!.opportunities = opportunities.map(({topic, role, reason}) => ({topic, role, reason}));
      for (const section of insightSections(plan, files)) {
        check(
          '追加検査「' + section.heading + '」の数値を元の集計と照合しました',
          same(
            sections.filter(s => s.topic === section.topic),
            [section]
          ),
          'report'
        );
        checks.at(-1)!.insight = section.topic;
      }
    }
  } catch {
    check('すべての成果物を読み取って照合できます', false, 'report');
  }
  return checks;
}
