import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import type {ModelCall} from '../../src/contracts/index.ts';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {loadProvider} from '../../src/models/provider.ts';
import {price} from '../../src/models/selection.ts';
import {plan} from '../../src/planning/planner.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {adjustment, counter} from '../fixtures/artifact-fixture.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {decisionResponse} from '../fixtures/research-fixture.ts';

const key = () => 'fixture-secret';
const ids = ['gpt-6.1-terra', 'gpt-6-luna', 'gpt-6.2-sol'];
const listed = (names: string[]) => Response.json({data: names.map(id => ({id}))});
const fixture = () =>
  loadProvider(key, async url => (url.endsWith('/decisions') ? Response.json(decisionResponse()) : listed(ids)));
const runner = async () => [{target: 'T3', name: '保存', ok: true}];
const replies: Record<string, object> = {
  ...counter,
  A1: {note: '修正してください。'},
  Q1: {note: '技術査読です。'},
  U1: {note: '操作確認です。'}
};
const complete = async ({task, adjustments}: ModelCall) => ({
  text: JSON.stringify(adjustments ? adjustment : replies[expectValue(task)]),
  input: 100,
  output: 30
});

test('ページをまたぐ取得、重複排除、用途外・未登録・非推奨の除外、更新', async () => {
  let n = 0;
  const api = await loadProvider(key, async (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.ok(options.headers != null);
    assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer fixture-secret');
    n++;
    if (n === 1) return Response.json({data: [{id: ids[0]}], has_more: true, last_id: 'p1'});
    if (n === 2) {
      assert.match(url, /after=p1/);
      return listed([ids[0], ids[1], 'gpt-5.4-nano', 'unknown', 'gpt-image-1']);
    }
    return listed([ids[0]]);
  });
  assert.ok(api.catalog.discovery?.groups && api.refresh && api.complete);
  assert.equal(api.catalog.discovery.count, 5);
  assert.deepEqual(api.catalog.models.map(m => m.id).sort(), ids.slice(0, 2).sort());
  assert.equal(api.catalog.discovery.groups['非推奨'], 1);
  assert.doesNotMatch(JSON.stringify(api.catalog), /fixture-secret/);
  await api.refresh();
  assert.equal(n, 2);
  await api.refresh(true);
  assert.equal(n, 3);
  assert.deepEqual(
    api.catalog.models.map(m => m.id),
    [ids[0]]
  );
  await assert.rejects(api.complete({model: ids[1]}));
});

test('一覧取得の失敗を説明して停止し、不明なモデルを実行しない', async t => {
  const api = await loadProvider(key, async () => new Response('fixture-secret', {status: 403}));
  const r = new Runtime({dir: ':memory:', provider: api});
  t.after(() => r.close());
  const id = r.start({mission: 'タスク管理ツール'});
  assert.equal(r.state(id).status, 'blocked');
  assert.match(r.read(id).events[0].text, /HTTP 403/);
  assert.doesNotMatch(JSON.stringify(r.read(id)), /fixture-secret/);
  assert.equal(r.state(id).cost, 0);
});

test('役割別選択、能力、最低品質、長さ制約、共通モデルと指定モデル', async () => {
  const {catalog} = await fixture();
  const choose = (config = {}) => plan(config, taxonomy.agents, catalog);
  assert.deepEqual(
    choose().tasks.map(t => t.model),
    [ids[2], ids[0], ids[0], ids[2], 'code']
  );
  assert.equal(choose({model: ids[1]}).tasks[0].model, null);
  assert.ok(
    choose({mode: 'uniform'})
      .tasks.slice(0, 4)
      .every(t => t.model === ids[2])
  );
  expectValue(catalog.models.find(m => m.id === ids[1])).skills = ['writing'];
  expectValue(catalog.models.find(m => m.id === ids[0])).context = 200;
  assert.equal(choose().tasks[2].model, ids[2]);
  assert.equal(choose().tasks[3].model, ids[2]);
  assert.equal(choose().tasks[3].effort, 'high');
  assert.match(expectValue(choose().tasks[2].excluded).join(','), /上限不足/);
  assert.equal(price({input: 2, cached: 1, write: 3, output: 4}, {input: 100, cached: 20, write: 10, output: 10}), 230);
});

test('同じ品質の共通候補でも作業ごとに異なる単価から1モデルを選ぶ', async () => {
  const catalog = {
    source: 'fixture',
    models: [
      {id: 'x', quality: 3, input: 1, output: 10},
      {id: 'y', quality: 3, input: 10, output: 1}
    ]
  };
  for (const mode of ['single', 'uniform']) {
    const p = plan({mode}, taxonomy.agents, catalog);
    assert.equal(new Set(p.tasks.slice(0, 4).map(t => t.model)).size, 1);
  }
});

test('構造化出力失敗で代替モデルに変更し、結果を保存・役割別に再利用', async t => {
  const provider = await fixture();
  const dir = mkdtempSync(join(tmpdir(), 'friday-observations-'));
  const r = new Runtime({dir, provider, runner});
  provider.complete = async request =>
    request.task === 'T3' && request.model === ids[0] ? {text: 'invalid', input: 100, output: 30} : complete(request);
  const s = await r.wait(r.start({mission: 'タスク管理アプリ'}));
  assert.equal(s.status, 'completed');
  assert.equal(s.iteration, 3);
  assert.ok(s.report && s.qualityHistory);
  assert.deepEqual(
    s.report.repairs.map(item => item.iteration),
    [2]
  );
  assert.equal(s.qualityHistory[0].iteration, 3);
  const change = r.read(s.id).events.find(e => e.type === 'model_change');
  assert.ok(change);
  assert.equal(change.model, ids[2]);
  assert.equal(change.previous, ids[0]);
  assert.equal(s.reserved, 0);
  r.close();
  const after = new Runtime({dir, provider, runner});
  t.after(() => after.close());
  const data = after.preview({}).tasks[2].ranking;
  assert.ok(data);
  assert.equal(expectValue(data.find(row => row.id === ids[0])?.stats).passed, 0);
  assert.equal(expectValue(data.find(row => row.id === ids[2])?.stats).retries, 1);
  assert.equal(expectValue(after.preview({live: false}).tasks[2].ranking)[0].stats, undefined);
});

test('試験での失敗を保存担当に帰属させ、再試行では別モデルを使う', async t => {
  const provider = await fixture();
  let n = 0;
  provider.complete = complete;
  const r = new Runtime({
    dir: ':memory:',
    provider,
    runner: async () => [
      {target: 'T2', ok: true, name: '画面'},
      {target: 'T3', ok: ++n > 1, name: '優先度'}
    ]
  });
  t.after(() => r.close());
  const s = await r.wait(r.start());
  assert.equal(s.status, 'completed');
  assert.equal(expectValue(s.plan.tasks.find(t => t.id === 'T3')).model, ids[2]);
  const history = r.observations.history(provider.catalog);
  assert.equal(
    expectValue(history.find(h => h.cap === 'cap.cases' && h.model === ids[0] && h.api === 'responses')).passed,
    0
  );
  assert.equal(
    expectValue(history.find(h => h.cap === 'cap.cases' && h.model === ids[1] && h.api === 'decisions')).passed,
    2
  );
  const ui = history.filter(h => h.cap === 'cap.author' && h.system === 'system2');
  assert.deepEqual(ui.map(h => h.api).sort(), ['chat', 'responses']);
  assert.equal(
    ui.reduce((sum, h) => sum + h.count, 0),
    2
  );
  assert.ok(
    ui.every(h => h.retries === 0),
    '合格後の追加改善は不具合の再試行には含めません'
  );
});

test('失敗率と遅延を選択に反映し、他の担当に混ぜない', async () => {
  const {catalog} = await fixture();
  const stats = {
    model: ids[0],
    cap: 'cap.cases',
    agent: 'cases',
    count: 4,
    passed: 1,
    input: 130,
    output: 145,
    avgMs: 500
  };
  const seconds = plan({}, taxonomy.agents, catalog).config.seconds;
  assert.equal(plan({}, taxonomy.agents, catalog, {}, [{...stats, passed: 4, avgMs: 95000}]).tasks[2].model, ids[0]);
  for (const h of [stats, {...stats, passed: 4, avgMs: seconds * 1000 + 1}]) {
    const p = plan({}, taxonomy.agents, catalog, {}, [h]);
    assert.equal(p.tasks[2].model, ids[2]);
    assert.equal(p.tasks[1].model, ids[0]);
    assert.equal(p.tasks[3].model, ids[2]);
  }
});
