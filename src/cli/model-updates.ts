import {randomUUID} from 'node:crypto';
import {lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {createInterface} from 'node:readline/promises';
import {fileURLToPath} from 'node:url';
import {readOpenAICatalog, type OpenAIConfig} from '../models/catalog.ts';
import {modelLimits, readModelDocs, standardPrices} from '../models/official-models.ts';
import {checksum} from '../tools/digest.ts';

const configPath = fileURLToPath(new URL('../../config/openai.json', import.meta.url));
const fields = ['input', 'cached', 'write', 'output', 'context', 'outputLimit'] as const;

// Keep one model per line, as in the hand-edited file. Only identifiers,
// numbers, flags and enum values occur in these inline records.
function format(config: OpenAIConfig) {
  const inline = (value: unknown) => JSON.stringify(value).replace(/":|,/g, '$& ');
  const fields = (value: object) =>
    Object.entries(value)
      .map(([key, v]) => '    ' + JSON.stringify(key) + ': ' + inline(v))
      .join(',\n');
  const text = [
    '{',
    '  "version": ' + JSON.stringify(config.version) + ',',
    '  "reference": ' + JSON.stringify(config.reference) + ',',
    '  "defaults": {',
    fields(config.defaults),
    '  },',
    '  "profiles": {',
    fields(config.profiles),
    '  },',
    '  "models": [',
    config.models.map(m => '    ' + inline(m)).join(',\n'),
    '  ]',
    '}',
    ''
  ].join('\n');
  readOpenAICatalog(JSON.parse(text));
  return text;
}

function replace(path: string, original: string, next: string) {
  const file = lstatSync(path);
  if (!file.isFile()) throw Error('更新先は通常ファイルに限ります。');
  const temporary = path + '.' + randomUUID() + '.tmp';
  writeFileSync(temporary, next, {flag: 'wx', mode: file.mode & 0o777});
  try {
    if (readFileSync(path, 'utf8') !== original)
      throw Error('照合中に openai.json が変更されました。もう一度実行してください。');
    renameSync(temporary, path);
  } catch (err) {
    unlinkSync(temporary);
    throw err;
  }
}

// Only refresh verified facts for already enrolled models visible to this key.
// No account-specific discovery data, API keys or inferred permissions go to disk.
export async function prepareModelUpdate(available: string[], path = configPath, read = readModelDocs) {
  const original = readFileSync(path, 'utf8');
  const config: OpenAIConfig = JSON.parse(original);
  const {models} = readOpenAICatalog(config);
  const targets = models.filter(m => available.includes(m.id));
  if (!targets.length) throw Error('更新対象の登録モデルがありません。');
  const prices = standardPrices(await read('pricing.md'), new Set(targets.map(m => m.id)));
  const changes: {id: string; field: string; before?: number; after: number}[] = [];
  for (let i = 0; i < targets.length; i += 3) {
    const batch = targets.slice(i, i + 3);
    const limits = await Promise.all(batch.map(async ({id}) => modelLimits(await read('models/' + id + '.md'), id)));
    for (const [index, current] of batch.entries()) {
      const {id} = current;
      const row = config.models.find(m => m.id === id)!;
      const values = {...prices.get(id)!, ...limits[index]};
      for (const field of fields) {
        const after = values[field];
        if (current[field] === after) continue;
        if (after === undefined) throw Error(id + ' のキャッシュ書き込み単価を確認できません。');
        changes.push({id, field, before: current[field], after});
        if ((field === 'context' || field === 'outputLimit') && config.defaults[field] === after) delete row[field];
        else row[field] = after;
      }
    }
  }
  if (!changes.length) return {changes};
  config.version = 'catalog-' + checksum(JSON.stringify(config.models)).slice(0, 16);
  const next = format(config);
  return {changes, version: config.version, save: () => replace(path, original, next)};
}

async function confirmUpdate() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const rl = createInterface({input: process.stdin, output: process.stdout});
  const cancel = new AbortController();
  rl.once('SIGINT', () => cancel.abort());
  rl.once('close', () => cancel.abort());
  try {
    const answer = await rl.question('config/openai.json を更新しますか？ [y/N] ', {signal: cancel.signal});
    return /^(y|yes)$/i.test(answer.trim());
  } catch (err) {
    if (cancel.signal.aborted) return false;
    throw err;
  } finally {
    rl.close();
  }
}

export async function updateModels(available: string[], update: boolean, dryRun: boolean) {
  console.log('公式の標準単価 (短い入力、100 万トークンあたりの米ドル) とトークン上限を照合します。');
  const proposal = await prepareModelUpdate(available);
  if (!proposal.save) {
    console.log('利用可能な登録モデルの設定に差分はありません。');
    return;
  }
  console.table(proposal.changes);
  console.log('設定の版が変わると、停止中の実行を再開できなくなる場合があります。');
  if (dryRun || (!update && !(await confirmUpdate()))) {
    console.log('変更は保存していません。差分を反映するには task models -- --update を実行してください。');
    return;
  }
  proposal.save();
  console.log('config/openai.json を更新しました。次回起動時に反映されます。', proposal.version);
}
