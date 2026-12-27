import {createInterface} from 'node:readline/promises';
import {Writable} from 'node:stream';
import {openAIKey} from '../platform/keychain.ts';

async function promptKey() {
  if (!process.stdin.isTTY) throw Error('端末で task key:set を実行してください。');
  const output = new Writable({
    write(_chunk, _encoding, done) {
      done(); // Do not echo input, including pasted text.
    }
  });
  const input = createInterface({input: process.stdin, output, terminal: true, historySize: 0});
  const cancel = new AbortController();
  input.once('SIGINT', () => cancel.abort());
  input.once('close', () => cancel.abort());
  try {
    process.stderr.write('API キーを入力してください(非表示)　');
    return await input.question('', {signal: cancel.signal});
  } catch {
    if (cancel.signal.aborted) return;
    throw Error('端末から API キーを読み込めませんでした。');
  } finally {
    input.close();
    process.stderr.write('\n');
  }
}

async function main() {
  const [action, ...extra] = process.argv.slice(2);
  if (extra.length || !['set', 'status'].includes(action))
    throw Error('task key:set または task key:status を引数なしで実行してください。');
  const exists = openAIKey.has();
  console.log('Friday · OpenAI');
  if (action === 'status') {
    console.log(exists ? 'キーチェーンに登録済みです。' : 'キーチェーンに登録されていません。');
    return;
  }
  if (exists) console.log('新しいキーを入力すると登録済みのキーを更新します。空欄で取り消せます。');
  const value = await promptKey();
  if (!value) {
    console.log('登録を取り消しました。');
    return;
  }
  openAIKey.save(value, exists);
  console.log('キーチェーンへの保存を確認しました。起動中の管制画面には次回のサーバー起動時に反映されます。');
}

if (import.meta.main)
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'キーチェーンを確認できませんでした。');
    process.exitCode = 1;
  });
