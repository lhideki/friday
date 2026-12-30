import assert from 'node:assert/strict';
import test from 'node:test';
import {demoLocal} from '../../scripts/demo-local.ts';

for (const strategy of ['single', 'hierarchical']) {
  test(strategy + ' の模擬操作では状態と操作の帰属を分け、実行ごとに初期化します', async () => {
    const run = (...args: string[]) => demoLocal(['--strategy=' + strategy, ...args]);
    const changed = await run('--mode=ensure');
    assert.equal(changed.mock, true);
    assert.equal(changed.strategy, strategy);
    assert.equal(changed.status, 'completed');
    assert.equal(changed.initial, 'off');
    assert.equal(changed.value, 'on');
    assert.equal(changed.receipt.calls, 3);
    assert.equal(changed.receipt.attributed, 1);
    assert.equal(changed.receipt.outcome, 'confirmed');

    const read = await run('--mode=read');
    assert.equal(read.status, 'completed');
    assert.equal(read.value, 'off');
    assert.equal(read.receipt.changes, 0);
    assert.equal(read.receipt.outcome, 'observed');

    const already = await run('--initial=on');
    assert.equal(already.receipt.outcome, 'already');
    assert.equal(already.receipt.changes, 0);
    assert.equal(already.receipt.calls, 1);

    const perform = await run('--mode=perform', '--initial=off', '--target=off');
    assert.equal(perform.receipt.outcome, 'confirmed');
    assert.equal(perform.receipt.changes, 1);

    const outside = await run('--mode=perform', '--external');
    assert.equal(outside.value, 'on');
    assert.equal(outside.status, 'failed');
    assert.equal(outside.receipt.accepted, 1);
    assert.equal(outside.receipt.attributed, 0);
    assert.equal(outside.receipt.confirmed, 0);
    assert.equal(outside.receipt.outcome, 'unattributed');
  });
}

test('模擬操作では実モデルや外部入力、重複する指定、矛盾した条件を拒否します', async () => {
  for (const args of [
    ['--live'],
    ['--file=test'],
    ['--strategy=auto'],
    ['--mode=read', '--target=on'],
    ['--external'],
    ['--mode=ensure', '--mode=perform'],
    ['--initial=unknown'],
    ['text']
  ])
    await assert.rejects(demoLocal(args));
});

test('両編成で模擬操作の枠不足と実行者不一致を区別し、再送を促しません', async () => {
  for (const strategy of ['single', 'hierarchical']) {
    const run = (...args: string[]) => demoLocal(['--strategy=' + strategy, '--mode=perform', ...args]);
    const short = await run('--calls=2');
    assert.equal(short.status, 'failed');
    assert.equal(short.receipt.outcome, 'infeasible');
    assert.equal(short.receipt.calls, 0);
    assert.equal(short.value, short.initial);
    assert.match(short.explanation, /操作枠.*必要 3.*残り 2/);
    assert.match(short.explanation, /変更の試行 0/);
    assert.match(short.explanation, /変更 1、事前照合 0、前後検査 2.*ホスト設定 2、実行機能の上限 16/);
    const outside = await run('--external');
    assert.match(outside.explanation, /実行者.*変更の試行 1.*照合済み 0.*再送/);
    for (const calls of ['0', '2.5', '4', '-2', ' 2', '1e0']) await assert.rejects(run('--calls=' + calls));
    await assert.rejects(demoLocal(['--mode=read', '--calls=2']));
  }
});
