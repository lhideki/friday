import type {
  Attachment,
  Calculation,
  Classification,
  Delivery,
  Metric,
  MetricGoal,
  PredictionData,
  Stages
} from '../../contracts/index.ts';
import {taxonomy} from '../../fleet/taxonomy.ts';
import {calculation, missionParts, prediction, tableCalculation} from '../../planning/mission.ts';
import {resolveWork} from '../../planning/work-graph.ts';
import {hasBinaryLabels, resolveTables, sourceFor} from './data-sources.ts';
import {goalLabel, hasBinaryTarget, metricGoal, metricNames, metricRequest, predictionData} from './prediction/data.ts';
import {partition} from './prediction/experiment.ts';
import {isTable, readTable, tableInputs} from './tabular.ts';
import {tableRequirements} from './result-table.ts';

// Each tool is registered once with its input type, output contract and
// prerequisites. Reading an artifact cannot grant permission to write it.
export const operations = [
  {cap: 'cap.fit', input: 'paired', files: ['candidates.json', 'cv-results.csv', 'oof.csv']},
  {
    cap: 'cap.predict',
    input: 'paired',
    needs: ['candidates.json'],
    files: ['metrics.json', 'validation.csv', 'submission.csv', 'predictions.csv']
  },
  {cap: 'cap.profile', input: 'table', files: ['profile.csv']},
  {cap: 'cap.measure', input: 'text', files: ['counts.csv']},
  {cap: 'cap.frequency', input: 'text', files: ['frequency.csv']}
];
const products: Record<string, string> = {
  'metrics.json': '評価指標',
  'submission.csv': '予測結果',
  'predictions.csv': '予測スコア',
  'validation.csv': '評価用の正解と予測',
  'cv-results.csv': '候補別の成績',
  'oof.csv': '交差検証の予測',
  'profile.csv': '列ごとの集計',
  'frequency.csv': '語の出現頻度',
  'counts.csv': '文章の計測結果'
};

// Decide once whether a request needs tabular input. A local registry
// must not affect unrelated missions or override user-supplied material.
export function computationRequest(
  classification: Classification,
  mission: string,
  attachments: Attachment[],
  override?: Metric
) {
  const {purpose, matches, artifactRequested, request} = classification;
  const eligible = !(
    artifactRequested ||
    !['answer', 'summary', 'compare'].includes(purpose) ||
    /(?:手順|方法(?!(?:の|を|も|について(?:も|は)?)(?:調査|調べ|リサーチ))|仕組み|コード例|計画だけ|とは|解説|説明して|実行しない|予測しない)|\b(?:how to|how can|explain|tutorial|without training)\b/i.test(
      request
    )
  );
  const {instruction, source} = missionParts(mission);
  const provided = !!(attachments.length || source);
  const files = tableInputs(attachments, mission);
  const metric = override && Object.hasOwn(metricNames, override) ? override : metricRequest(instruction);
  const benchmark =
    !!metric ||
    matches.includes('cap.fit') ||
    /(?:性能|精度|正解率|スコア).{0,12}(?:最大|向上|改善|上げ|高め|最適|追求)|\b(?:best|highest|maximi[sz]e|optimi[sz]e|improve)\b.{0,30}(?:score|accuracy|performance|model)/i.test(
      instruction
    );
  const predict = prediction.test(instruction) || benchmark;
  const dataset = /データセット|登録(?:済み)?(?:の)?データ|\bdata\s?set\b/i.test(instruction);
  const namedInput = dataset || benchmark || matches.includes('cap.predict') || matches.includes('cap.profile');
  const resource = eligible && !provided && (namedInput || predict) ? sourceFor(instruction, namedInput) : undefined;
  const missing =
    eligible &&
    dataset &&
    !provided &&
    !resource &&
    !matches.includes('cap.predict') &&
    (predict || matches.includes('cap.profile') || calculation.test(instruction) || tableCalculation.test(instruction));
  return {mission, instruction, source, files, eligible, metric, predict, resource, missing, matches, attachments};
}

export type ComputationRequest = ReturnType<typeof computationRequest>;

// Live work selects an output contract, never a local implementation.
// Registered, deterministic routines remain available for offline demos
// and previously authorized runs. No new capabilities on resume.
export function dynamicDelivery(initial: Delivery, input: ComputationRequest): Delivery {
  const {instruction, files: tables, resource, predict, metric, attachments, eligible} = input;
  if (initial.kind === 'analysis' && !tables.length) return initial;
  const dataTask = (tables.length > 0 || resource) && (predict || tableCalculation.test(instruction));
  if (
    !initial.goals &&
    initial.kind !== 'analysis' &&
    (!(calculation.test(instruction) || dataTask) ||
      !['text', 'research'].includes(initial.format) ||
      !eligible ||
      ['handoff', 'design'].includes(initial.purpose ?? '') ||
      attachments.some(a => a.kind !== 'text') ||
      /(?:計算|集計)(?:する|の)?(?:式|方法|手法)|計算機|電卓|手順|説明|とは|実行しない/.test(instruction))
  )
    return initial;
  const notice =
    '実行担当は命題に応じた処理を通信なしの仮想シェルで実行します。共有処理は Manager が ToolMaker に依頼し、独立検査を経て利用します。ホストのファイルや認証情報は渡しません。';
  if (initial.metric)
    return {
      ...initial,
      dynamic: true,
      goals: ['metrics.json'],
      name: '予測と評価',
      goal: '命題と調査結果に応じて予測手法を作成し、未使用のデータで評価します。',
      notice: initial.notice + notice,
      downloads: [
        ...(initial.downloads ?? []).filter(d => d.file !== 'profile.csv'),
        {file: 'candidates.json', label: '生成した手法と検証履歴'}
      ]
    };
  const resultTable = attachments.some(isTable) ? tableRequirements(input.mission) : undefined;
  return {
    kind: 'computation',
    format: 'text',
    dynamic: true,
    ...(resultTable ? {resultTable} : {}),
    name: '計算結果',
    goals: ['result.csv'],
    ...(resource ? {resource} : {}),
    downloads: [
      {file: 'result.csv', label: '計算結果'},
      {file: 'tool.json', label: '使用した処理'}
    ],
    goal: '入力に合わせて計算方法を組み立て、別の実行環境で出力を再確認します。',
    notice: notice + (metric ? '計算の再現性を確認します。指定した性能目標の達成は独立に判定できません。' : '')
  };
}

export function computationFor(request: ComputationRequest, goalOverride?: MetricGoal): Delivery | undefined {
  if (!request.eligible) return;
  const {instruction, source, files, metric, predict, resource, matches, attachments} = request;
  const tables = resource || files.length;
  const input = source || attachments.some(a => a.kind === 'text' && !isTable(a));
  const select = new Set(matches);
  // A metric (including F1) does not imply two classes. The binary
  // evaluator needs an explicit request or evidence from the actual input.
  if (predict && (hasBinaryLabels(resource) || hasBinaryTarget(files))) select.add('cap.predict');
  // Data quality can be checked independently of candidate selection.
  if (select.has('cap.predict')) select.add('cap.profile');
  const goals = operations
    .filter(
      op =>
        select.has(op.cap) &&
        op.cap !== 'cap.fit' &&
        (op.input === 'text' ? input && !tables : op.input === 'table' ? tables : true)
    )
    .map(op => op.files[0]);
  if (!goals.length) return;
  const work = resolveWork(goals, operations);
  const chosen = work.some(op => op.input === 'paired') ? (metric ?? 'accuracy') : undefined;
  const objective = chosen && (goalOverride?.metric === chosen ? goalOverride : metricGoal(instruction, chosen));
  const names = goals.map(f => taxonomy.concepts[work.find(op => op.files.includes(f))!.cap].name);
  const downloads = work
    .flatMap(op => op.files)
    .filter(f => products[f])
    .map(file => ({file, label: products[file]}));
  return {
    kind: 'computation',
    format: 'text',
    goals,
    resource,
    downloads,
    metric: chosen,
    name: names.join('・'),
    ...(objective ? {metricGoal: objective} : {}),
    goal: work.map(op => taxonomy.concepts[op.cap].definition).join(''),
    notice:
      (resource ? '登録済みのデータを使用します。' : 'ご指定の入力を使用します。') +
      (chosen ? '選択基準は ' + metricNames[chosen] + ' です。' : '') +
      (objective ? '最終評価の目標は ' + goalLabel(objective) + ' です。' : '') +
      '計算と検証はローカルで実行します。外部への提出は行いません。'
  };
}

export function computeStages(delivery: Delivery): Stages {
  const order: {cap: string; files: string[]; needs?: string[]}[] =
    delivery.dynamic && !delivery.metric
      ? [{cap: 'cap.composeTool', files: ['result.csv', 'tool.json']}]
      : resolveWork(delivery.goals ?? [], operations);
  const jobs = order.map((op, i) => ({...op, id: i < 2 ? 'T' + (i + 2) : 'X' + (i - 1)}));
  const review = delivery.assisted;
  const stages: Stages = {
    T1: ['入力と評価条件の確認', 'cap.design', [], ['spec.json'], review ? 3 : 0, 240, 120, {tool: 'plan'}]
  };
  for (const op of jobs) {
    const deps = (op.needs ?? []).map(f => jobs.find(j => j.files.includes(f))!.id);
    const generate = delivery.dynamic && op.id === 'T2';
    stages[op.id] = [
      generate ? 'ツールの作成と実行' : taxonomy.concepts[op.cap].name,
      op.cap,
      deps.length ? deps : ['T1'],
      op.files,
      generate ? 3 : 0,
      generate ? 1700 : 0,
      generate ? 1600 : 0,
      {tool: op.cap}
    ];
  }
  const results = jobs.map(j => j.id);
  const targets = jobs.filter(j => delivery.goals?.includes(j.files[0])).map(j => j.id);
  if (delivery.reviewers?.includes('Reviewer')) {
    stages.Q1 = [
      '検証方法と数値の査読',
      'cap.review',
      ['T1', ...targets],
      ['review.json'],
      3,
      550,
      150,
      {tool: 'assess'}
    ];
    results.push('Q1');
  }
  if (delivery.reviewers?.includes('UserReviewer')) {
    stages.U1 = [
      '利用時の注意点を確認',
      'cap.usability',
      ['T1', ...targets],
      ['usability-1.json'],
      3,
      550,
      150,
      {tool: 'assess'}
    ];
    results.push('U1');
  }
  stages.T4 = [
    '結果と根拠の統合',
    'cap.merge',
    results,
    ['answer.md', 'answer.json'],
    review ? 3 : 0,
    720,
    160,
    {tool: 'report'}
  ];
  stages.T5 = ['入力と実測値の照合', 'cap.checkEvidence', ['T4'], ['tests.json'], 0, 0, 0, {tool: 'verify'}];
  return stages;
}

export function computationInput(
  delivery: Delivery,
  mission: string,
  attachments: Attachment[]
): Calculation | PredictionData {
  if (delivery.dynamic && !delivery.metric) {
    const {instruction, source} = missionParts(mission);
    const tables = (
      delivery.resource
        ? resolveTables(delivery.resource, attachments, mission).files
        : tableInputs(attachments, mission)
    ).map(file => readTable(file));
    const texts = attachments.flatMap(a => (a.kind === 'text' && !isTable(a) ? [a.text] : []));
    if (source && !tables.length && !texts.length) texts.push(source);
    const spec = {
      inputs: tables.length + texts.length,
      ...(delivery.resultTable ? {resultTable: delivery.resultTable} : {}),
      shape: tables.map(t => ({columns: t.columns.length, rows: t.rows.length}))
    };
    return {spec, input: {instruction: instruction + (delivery.resultTable?.extra ?? ''), tables, texts}};
  }
  const work = resolveWork(delivery.goals ?? [], operations);
  if (work.every(op => op.input === 'text')) {
    const {source} = missionParts(mission);
    if (attachments.some(f => f.kind !== 'text')) throw Error('計測対象はテキストで指定してください。');
    const texts = attachments.length ? attachments.map(a => a.text ?? '') : [source];
    if (!texts.every(t => t.trim())) throw Error('計測する文章を添付するか、命題の後に改行して入力してください。');
    return {texts, spec: {inputs: texts.length}};
  }
  const input = resolveTables(delivery.resource, attachments, mission);
  const data: PredictionData | Calculation = work.some(op => op.input === 'paired')
    ? predictionData(input, delivery.metric)
    : {spec: {dataset: input.name, ...(input.source ? {source: input.source} : {})}};
  if (delivery.metricGoal) data.spec.metricGoal = delivery.metricGoal;
  if (delivery.dynamic && 'labeled' in data) {
    // Local catalogs and attachments are both private inputs.
    const development = partition(data).folds.flat();
    data.spec.fields = data.features.map((key, index) => ({
      key: 'x' + index,
      type: development.some(r => r.fields[key] && !Number.isFinite(Number(r.fields[key]))) ? 'text' : 'number'
    }));
  }
  if (work.some(op => op.input === 'table')) data.tables = input.files.map(file => readTable(file));
  return data;
}
