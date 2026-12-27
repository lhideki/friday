import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {parseCommand} from '../../src/cli/options.ts';

test('モデル照合と更新は models だけで選択でき、互いに排他的です', () => {
  assert.equal(parseCommand(['models']).update, false);
  assert.equal(parseCommand(['models', '--update']).update, true);
  assert.equal(parseCommand(['models', '--dry-run']).dryRun, true);
  for (const args of [
    ['models', '--update', '--dry-run'],
    ['models', '--mock'],
    ['models', '--update', '--budget=1'],
    ['models', '--update', 'unexpected'],
    ['mission', '--update', '実行'],
    ['plan', '--dry-run', '計画']
  ])
    assert.throws(() => parseCommand(args), Error, args.join(' '));
});

test('計画は --mock でオフラインになり、手動予算はマイクロドル単位で保持します', () => {
  const opts = parseCommand([
    'plan',
    '--mock',
    '--budget=0.123456',
    '--seconds=600',
    '--iterations=3',
    '--no-join',
    '計画を作成してください。'
  ]);
  assert.equal(opts.budget, 123456);
  assert.equal(opts.allowJoins, false);
  assert.equal(opts.iterations, 3);
  assert.equal(opts.seconds, 600);
  assert.equal(opts.mock, true);
  assert.equal(opts.live, false);
  assert.equal(parseCommand(['demo', '--budget=0']).budget, 0);
  assert.equal(parseCommand(['mission', '提案']).iterations, undefined);
});

test('計画の添付はファイル名と内容だけを引き渡します', t => {
  const dir = mkdtempSync(join(tmpdir(), 'friday-input-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const path = join(dir, 'input.csv');
  const content = Buffer.from('項目,件数\nA,2\n');
  writeFileSync(path, content);
  const {attachments} = parseCommand(['plan', '--mock', '--file=' + path]);
  assert.deepEqual(attachments, [{name: 'input.csv', data: content.toString('base64')}]);
});

test('無視される予算指定やモデル接続の矛盾を実行前に拒否します', () => {
  for (const args of [
    ['demo', '--live', '--mock'],
    ['compare', '--mock', '--live'],
    ['mission', '--mock', '集計'],
    ['compare', '--budget=1'],
    ['demo', '--live', '--budget=0'],
    ['demo', '--live', '--seconds=10'],
    ['mission', '--budget=0', '--budget=1', '集計'],
    ['plan', '--mock', '--budget=10.000001', '集計'],
    ['plan', '--seconds=86401', '集計'],
    ['plan', '--iterations=7', '集計'],
    ['demo', '--budegt=0'],
    ['mission', '--approve-search=1-2-3', '集計']
  ])
    assert.throws(() => parseCommand(args), Error, args.join(' '));
  assert.equal(parseCommand(['demo', '--', '--live']).live, false);
});

test('追加調査は見積もりの照会、承認、見送りを区別し、条件の上書きを拒否します', () => {
  const resume = ['resume', '00000000-0000-0000-0000-000000000001'];
  assert.equal(parseCommand(resume).quoting, true);
  assert.equal(parseCommand([...resume, '--skip-search']).approval, '--skip-search');
  const approved = parseCommand([...resume, '--approve-search=2-18-1', '--pdf']);
  assert.equal(approved.approval, '--approve-search=2-18-1');
  assert.equal(approved.quoting, false);
  assert.equal(approved.resumeId, resume[1]);
  assert.throws(() => parseCommand([...resume, '--budget=2']), /予算・時間・反復条件/);
  for (const flags of [['--skip-search', '--approve-search=1-2-3'], ['--file=input.csv'], ['--no-join']])
    assert.throws(() => parseCommand([...resume, ...flags]), /task mission:resume/);
});
