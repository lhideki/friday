import assert from 'node:assert/strict';
import test from 'node:test';
import {loadProvider} from '../../src/models/provider.ts';
import {keychain} from '../../src/platform/keychain.ts';

const secret = 'fixture-only-' + 'x'.repeat(160) + String.raw`+'"/\-=`;
const result = (status: number, stdout = '', stderr = '') => ({status, stdout, stderr});

test('未登録の場合だけモックにし、アクセス拒否時は API を呼ばず停止します', async () => {
  const send = () => assert.fail('キーが無効なら送信しません');
  const missing = await loadProvider(keychain(() => result(44)).read, send);
  assert.ok(!missing.catalog.live);
  assert.equal(missing.complete, undefined);
  await assert.rejects(loadProvider(keychain(() => result(1)).read, send), /アクセス権/);
});

test('認証先を OpenAI に固定し、取得したキーをモデル設定に含めません', async () => {
  let reads = 0;
  const item = keychain(args => {
    assert.deepEqual(args, ['find-generic-password', '-s', 'com.inoue-kobo.friday', '-a', 'OPENAI_API_KEY', '-w']);
    reads++;
    return result(0, secret + '\n');
  });
  const paths: string[] = [];
  const model = 'gpt-5.4-mini';
  const api = await loadProvider(item.read, async (url, init) => {
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + secret);
    assert.ok(!String(init.body).includes(secret));
    paths.push(url);
    if (url.endsWith('/models')) return Response.json({data: [{id: model}]});
    return Response.json({choices: [{message: {content: '{}'}}]});
  });
  assert.ok(api.complete);
  await api.complete({model, task: 'T1', prompt: 'test'});
  assert.equal(reads, 1);
  assert.deepEqual(paths, ['https://api.openai.com/v1/models', 'https://api.openai.com/v1/chat/completions']);
  assert.ok(!JSON.stringify(api).includes(secret));
});

test('登録状況の確認では値を取得せず、新規登録と更新は引数にキーを含めずに読み戻します', () => {
  let value: string | undefined;
  const hex = Buffer.from(secret).toString('hex');
  const commands: string[][] = [];
  const item = keychain((args, input) => {
    commands.push(args);
    assert.ok(!args.join(' ').includes(secret) && !args.join(' ').includes(hex));
    if (input) {
      assert.deepEqual(args, ['-i']);
      assert.equal(input.includes(' -U '), value !== undefined);
      assert.equal(input.trim().split('\n').length, 1);
      assert.ok(input.startsWith('add-generic-password -s com.inoue-kobo.friday -a OPENAI_API_KEY '));
      value = Buffer.from(input.trim().split(' -X ')[1], 'hex').toString('utf8');
      return result(0);
    }
    if (!value) return result(44);
    return result(0, args.includes('-w') ? value + '\n' : 'metadata');
  });
  assert.equal(item.has(), false);
  assert.ok(!commands[0].includes('-w'));
  assert.equal(item.read(), undefined);
  item.save(secret);
  assert.equal(value, secret);
  assert.ok(commands.at(-1)?.includes('-w'));
  assert.ok(item.has());
  assert.ok(!commands.at(-1)?.includes('-w'));
  item.save('replacement', true);
  assert.equal(item.read(), 'replacement');
});

test('未登録とアクセス拒否を区別し、読み戻し不一致・不正な入力・実行失敗で機密情報を表示しません', () => {
  for (const reply of [
    result(1, secret, secret),
    result(44, secret, 'security: SecKeychainSearchCreateFromAttributes: ' + secret),
    result(0, ''),
    result(0, secret + '\nbroken\n')
  ]) {
    assert.throws(
      () => keychain(() => reply).read(),
      (error: Error) => {
        assert.ok(!error.message.includes(secret));
        return true;
      }
    );
  }
  const wrong = keychain(() => result(0, 'unrelated-key\n'));
  assert.throws(() => wrong.save(secret), /保存を確認できません/);
  const failed = keychain(() => result(1, secret, secret));
  assert.throws(() => failed.save(secret), /保存を確認できません/);
  const item = keychain(() => assert.fail('不正なキーでコマンドを実行しません'));
  for (const bad of ['', 'has space', 'x\nhelp', 'a'.repeat(4096)]) assert.throws(() => item.save(bad), /API キー/);
});
