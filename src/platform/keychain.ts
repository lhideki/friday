import {spawnSync} from 'node:child_process';

const selector = ['-s', 'com.inoue-kobo.friday', '-a', 'OPENAI_API_KEY'];
const notFound = 44; // errSecItemNotFound (-25300) as a process exit status.

type Command = (args: string[], input?: string) => {status: number | null; stdout: string; stderr: string};

const security: Command = (args, input) => {
  if (process.platform !== 'darwin') throw Error('この操作には macOS のキーチェーンが必要です。');
  return spawnSync('/usr/bin/security', args, {
    input,
    encoding: 'utf8',
    env: {LC_ALL: 'C'},
    timeout: 60000,
    maxBuffer: 16384
  });
};

function validate(value: string) {
  if (!/^[\x21-\x7e]+$/.test(value)) throw Error('API キーには空白を含まない半角英数字と記号を使用してください。');
}

export function keychain(run: Command = security) {
  function find(password: boolean) {
    const result = run(['find-generic-password', ...selector, ...(password ? ['-w'] : [])]);
    if (result.status === notFound && !result.stderr.includes('SecKeychainSearchCreateFromAttributes:')) return;
    if (result.status !== 0)
      throw Error('キーチェーンを読み込めません。ロックと Friday の項目へのアクセス権を確認してください。');
    return result.stdout;
  }
  function read() {
    const value = find(true)?.replace(/\r?\n$/, '');
    if (value !== undefined) validate(value);
    return value;
  }
  function save(value: string, replace = false) {
    validate(value);
    // Hex keeps quotes and delimiters out of security's interactive syntax.
    // Send one command via a private pipe, never via argv or a shell.
    const command =
      [
        'add-generic-password',
        ...selector,
        '-l',
        '"Friday (https://api.openai.com)"',
        ...(replace ? ['-U'] : []),
        '-X',
        Buffer.from(value).toString('hex')
      ].join(' ') + '\n';
    if (command.length >= 4096) throw Error('API キーが長すぎます。');
    const result = run(['-i'], command);
    if (result.status !== 0 || read() !== value)
      throw Error('キーチェーンへの保存を確認できません。ロックとアクセス権を確認してください。');
  }
  return {read, save, has: () => find(false) !== undefined};
}

export const openAIKey = keychain();
