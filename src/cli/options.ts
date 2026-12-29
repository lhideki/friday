import {readFileSync, statSync} from 'node:fs';
import {basename} from 'node:path';
import {parseArgs} from 'node:util';
import type {ReviewMode, Upload} from '../contracts/index.ts';
import {attachmentLimits} from '../planning/attachments.ts';
import {maxBudget} from '../planning/budget.ts';
import {sample} from '../planning/scope.ts';
import {maxSeconds} from '../shared/time.ts';

const commands = ['demo', 'compare', 'mission', 'resume', 'models', 'plan'] as const;
const flags = {
  update: {type: 'boolean'},
  'dry-run': {type: 'boolean'},
  pdf: {type: 'boolean'},
  live: {type: 'boolean'},
  mock: {type: 'boolean'},
  'no-join': {type: 'boolean'},
  'search-topic': {type: 'string'},
  'final-review': {type: 'string'},
  file: {type: 'string', multiple: true},
  strategy: {type: 'string'},
  budget: {type: 'string'},
  seconds: {type: 'string'},
  iterations: {type: 'string'},
  'approve-search': {type: 'string'},
  'skip-search': {type: 'boolean'}
} as const;

function readArgs(args: string[]) {
  try {
    return parseArgs({args, options: flags, allowPositionals: true, tokens: true});
  } catch {
    throw Error('オプションの名前と値を確認してください。例　--budget=1 --seconds=90');
  }
}

function readAttachments(paths: string[]): Upload[] {
  if (paths.length > attachmentLimits.count) throw Error('--file=ファイル名 は5件までです');
  let bytes = 0;
  return paths.map(path => {
    if (!path) throw Error('--file=ファイル名 を指定してください。');
    const stat = statSync(path);
    bytes += stat.size;
    if (!stat.isFile() || bytes > attachmentLimits.bytes) throw Error('通常ファイルを合計8 MiBまで指定してください');
    return {name: basename(path), data: readFileSync(path, 'base64')};
  });
}

function parseBudget(value?: string) {
  if (value === undefined) return undefined;
  if (!/^\d+(?:\.\d{1,6})?$/.test(value) || Number(value) > maxBudget / 1e6)
    throw Error('予算は --budget=0.02 のように 0 〜 10 USD で指定してください');
  return Math.round(Number(value) * 1e6);
}

export function parseCommand(argv: string[]) {
  const [name = 'demo', ...args] = argv;
  const cmd = commands.find(command => command === name);
  if (!cmd) throw Error('demo / compare / mission / resume / models / plan を指定してください。');
  const {values, positionals, tokens} = readArgs(args);
  const used = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (token.name !== 'file' && used.has(token.name)) throw Error('--' + token.name + ' は1回だけ指定してください。');
    used.add(token.name);
  }

  const preview = cmd === 'plan',
    resuming = cmd === 'resume',
    auto = cmd === 'mission' || preview;
  const live = cmd === 'mission' || resuming || !!values.live;
  const mock = !!values.mock;
  const finalReview = values['final-review'];
  if (used.has('search-topic') && (!auto || !values['search-topic']?.trim()))
    throw Error('--search-topic は plan または mission で公開の検索語を指定してください。');
  if (finalReview !== undefined && (!auto || (finalReview !== 'independent' && finalReview !== 'self')))
    throw Error('plan または mission に --final-review=independent または --final-review=self を指定してください。');
  if (mock && live) throw Error('実モデルを使うコマンドと --mock は併用できません。');
  if (values.live && cmd !== 'demo' && cmd !== 'compare')
    throw Error('--live は demo または compare で指定してください。');
  const update = !!values.update,
    dryRun = !!values['dry-run'];
  if ((update || dryRun) && cmd !== 'models') throw Error('--update と --dry-run は models 専用です。');
  if (cmd === 'models' && (positionals.length || used.size > 1 || (used.size && !update && !dryRun)))
    throw Error('models には --update または --dry-run のいずれかを指定してください。');
  if (cmd === 'compare' && values.strategy !== undefined)
    throw Error('比較では編成を固定できません。plan、demo、mission で指定してください。');
  if (values.strategy !== undefined && !values.strategy.trim()) throw Error('編成方式を指定してください。');
  if (preview && values.pdf) throw Error('推定時には PDF を出力できません。');
  if (!auto && !(cmd === 'demo' && !live) && (used.has('seconds') || used.has('iterations') || used.has('budget')))
    throw Error(
      'このコマンドでは予算・時間・反復条件が固定されています。上限の指定には plan、demo のモック実行、または mission を使用してください。'
    );

  const approve = values['approve-search'];
  const skip = values['skip-search'];
  if (resuming) {
    if (
      positionals.length !== 1 ||
      !/^[0-9a-f-]{36}$/.test(positionals[0]) ||
      (approve !== undefined && (!/^\d+-\d+-\d+$/.test(approve) || skip)) ||
      [...used].some(key => !['approve-search', 'skip-search', 'pdf'].includes(key))
    )
      throw Error(
        'task mission:resume -- 実行ID に続けて、表示された承認用の指定または --skip-search を付けてください。'
      );
  } else if (skip || approve !== undefined) throw Error('追加調査の指定は再開時のみ使用できます。');
  const approval = skip ? '--skip-search' : approve ? '--approve-search=' + approve : undefined;

  if (
    values.seconds !== undefined &&
    (!/^\d+$/.test(values.seconds) || +values.seconds < 1 || +values.seconds > maxSeconds)
  )
    throw Error('制限時間は --seconds=3600 のように 1〜' + maxSeconds + ' 秒で指定してください。');
  if (values.iterations !== undefined && !/^[1-6]$/.test(values.iterations))
    throw Error('最大反復は --iterations=3 のように 1〜6 で指定してください。');
  const budget = parseBudget(values.budget);
  const mission =
    positionals[0] ??
    (values.file?.length && (auto || (!live && cmd === 'demo'))
      ? '添付資料の要件を満たしてください。'
      : auto
        ? ''
        : sample);
  if (positionals.length > 1 || !mission.trim()) throw Error('命題を1つ指定してください。');

  return {
    cmd,
    update,
    dryRun,
    mission,
    resumeId: resuming ? positionals[0] : undefined,
    approval,
    pdf: !!values.pdf,
    preview,
    allowJoins: !values['no-join'],
    searchTopic: values['search-topic']?.trim(),
    finalReview: finalReview as ReviewMode | undefined,
    auto,
    resuming,
    quoting: resuming && !approval,
    live,
    mock,
    strategy: values.strategy ?? 'auto',
    budget,
    iterations: values.iterations === undefined ? undefined : Number(values.iterations),
    seconds: values.seconds === undefined ? undefined : Number(values.seconds),
    attachments: readAttachments(values.file ?? [])
  };
}
