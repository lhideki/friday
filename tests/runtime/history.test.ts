import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {importExamples} from '../../src/persistence/run-store.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {createDashboard} from '../../src/server/server.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {listen} from '../fixtures/http.ts';

const runner = async () => [{name: '画面確認', ok: true, target: 'T2'}];

test('終了した1件を原子的に削除し、CLI の原本・別の実行・再起動後の除外を維持する', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'friday-history-'));
  const cli = new Runtime({dir: join(dir, 'cli'), runner});
  const source = join(dir, 'cli', 'runs.sqlite');
  const id = cli.start({fault: false});
  await cli.wait(id);
  cli.close();
  const r = new Runtime({dir, runner});
  importExamples(r, source);
  const second = r.start({fault: false});
  await r.wait(second);
  const before = r.read(id);
  const files = r.files(id, 1, 1);
  assert.ok(before.events.length > 1 && files['spec.json'] && files['tests.json']);
  r.db.exec("CREATE TRIGGER test_rollback BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'injected'); END");
  assert.throws(() => r.deleteRun(id), /injected/);
  assert.deepEqual(r.read(id), before);
  assert.deepEqual(r.files(id, 1, 1), files);
  assert.equal(expectValue(r.db.prepare('SELECT count(*) n FROM excluded_imports').get()).n, 0);
  r.db.exec('DROP TRIGGER test_rollback');
  r.deleteRun(id);
  assert.throws(() => r.state(id), {status: 404});
  assert.deepEqual(r.files(id, 1, 1), {});
  assert.equal(expectValue(r.db.prepare('SELECT count(*) n FROM events WHERE run=?').get(id)).n, 0);
  assert.deepEqual(
    r.list().map(s => s.id),
    [second]
  );
  r.close();

  const after = new Runtime({dir, runner});
  t.after(() => after.close());
  importExamples(after, source);
  assert.deepEqual(
    after.list().map(s => s.id),
    [second]
  );
  assert.equal(after.state(second).status, 'completed');
  const original = new Runtime({dir: join(dir, 'cli'), runner});
  t.after(() => original.close());
  assert.deepEqual(original.read(id), before);
});

test('削除 API は実行中、停止待ち、一時停止中と別オリジンの削除を拒否する', async t => {
  const r = new Runtime({dir: ':memory:', runner, pace: 120});
  t.after(() => r.close());
  const server = createDashboard(r);
  const base = await listen(server, t);
  const id = r.start({fault: false, attachments: [{name: 'memo.md', data: 'bWVtbw=='}]});
  const url = base + '/api/runs/' + id;
  const headers = {'X-Friday': '1'};
  const del = (h: HeadersInit = headers, path = url) => fetch(path, {method: 'DELETE', headers: h});
  assert.throws(() => r.deleteRun(id), {status: 409});
  r.control(id, 'pause');
  assert.throws(() => r.deleteRun(id), {status: 409});
  assert.equal((await r.wait(id)).status, 'paused');
  assert.equal((await del()).status, 409);
  const other = r.start({mission: '調査と比較'});
  const batch = (ids: string[], confirm = true) =>
    fetch(base + '/api/runs/delete', {
      method: 'POST',
      headers: {...headers, 'content-type': 'application/json'},
      body: JSON.stringify({ids, confirm})
    });
  assert.equal((await batch([other, id])).status, 409);
  assert.equal((await batch([other, '00000000-0000-0000-0000-000000000000'])).status, 404);
  assert.equal((await batch([other], false)).status, 400);
  for (const ids of [[], [other, other], ['*']]) assert.equal((await batch(ids)).status, 400);
  assert.equal(r.state(other).status, 'blocked');
  assert.deepEqual(await (await batch([other])).json(), {deleted: [other]});
  assert.equal(r.inputs(id).length, 1);
  r.control(id, 'cancel');
  assert.equal(r.inputs(id).length, 0);
  assert.equal((await del({})).status, 403);
  assert.equal((await del({...headers, origin: 'https://example.invalid'})).status, 403);
  for (const path of ['/audit', '/control']) assert.equal((await del(headers, url + path)).status, 404);
  assert.equal((await del(headers, base + '/api/runs')).status, 404);
  assert.equal((await fetch(url)).status, 200);
  assert.deepEqual(await (await del()).json(), {deleted: id});
  assert.equal((await del()).status, 404);
  assert.equal((await fetch(url)).status, 404);
  assert.equal((await fetch(url + '/audit')).status, 404);
  assert.equal((await fetch(base + '/apps/' + id + '/1/1/spec.json')).status, 404);
  assert.deepEqual(await (await fetch(base + '/api/runs')).json(), []);
});
