import assert from 'node:assert/strict';
import {appendFileSync, existsSync, mkdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {openAIModels} from '../../src/models/catalog.ts';
import {prepareAttachments} from '../../src/planning/attachments.ts';
import {plan} from '../../src/planning/planner.ts';
import {resolveTables} from '../../src/tools/computation/data-sources.ts';
import {computationInput} from '../../src/tools/computation/planning.ts';
import {useLocalData} from '../fixtures/local-data.ts';

const directory = useLocalData();
const mission = '測定標本のデータセットで最高性能を目指してください。評価指標はF1です。';
const live = {source: 'fixture', live: true, models: openAIModels};

test('カタログがない環境でも通常の命題と添付を扱い、実測に必要な入力の不足を知らせます', t => {
  const empty = join(directory, 'absent');
  process.env.FRIDAY_DATA_DIR = empty;
  t.after(() => {
    process.env.FRIDAY_DATA_DIR = directory;
  });
  for (const catalog of [taxonomy.catalog, live]) {
    for (const request of ['観測記録の入力アプリを作ってください。', 'データセットの分析方法を教えてください。']) {
      assert.deepEqual(plan({mission: request}, taxonomy.agents, catalog).issues, []);
    }
    const absent = plan({mission}, taxonomy.agents, catalog);
    assert.equal(absent.delivery.resource, undefined);
    assert.match(absent.issues.join(), /データセット.*添付/);
    const attachments = prepareAttachments([{name: 'my.csv', data: Buffer.from('a,b\n1,2\n3,4').toString('base64')}]);
    const posted = plan(
      {mission: '添付のデータセットの欠損率を集計してください。', attachments},
      taxonomy.agents,
      catalog
    );
    assert.deepEqual(posted.issues, []);
    assert.equal(posted.delivery.resource, undefined);
    assert.equal(posted.delivery.kind, 'computation');
  }
  assert.equal(existsSync(empty), false);
  assert.throws(() => resolveTables('sample-rows', [], mission), /未登録/);
});

test('ローカルの別名でデータを選び、モデル向けの列名を匿名化して変更された表を保留します', () => {
  const p = plan({mission}, taxonomy.agents, live);
  assert.deepEqual(p.issues, []);
  assert.equal(p.delivery.resource, 'sample-rows');
  const input = computationInput(p.delivery, mission, []);
  assert.ok('features' in input);
  assert.deepEqual(
    input.spec.fields?.map(f => f.key),
    ['x0', 'x1', 'x2']
  );
  assert.doesNotMatch(JSON.stringify(input.spec.fields), /LocalLevel|LocalBand|LocalIndex/);
  appendFileSync(join(directory, 'sample-rows', 'query.csv'), '\n');
  assert.match(plan({mission}).issues.join(), /登録した内容と一致しません/);
});

test('登録ファイルの外を指す指定を拒否し、無関係な命題ではカタログを開きません', t => {
  const malformed = join(directory, 'broken');
  mkdirSync(malformed);
  writeFileSync(
    join(malformed, 'catalog.yaml'),
    'bad:\n  name: Sample\n  files:\n    "../outside.csv": "' + '0'.repeat(64) + '"\n'
  );
  process.env.FRIDAY_DATA_DIR = malformed;
  t.after(() => {
    process.env.FRIDAY_DATA_DIR = directory;
  });
  assert.throws(() => resolveTables('bad', [], mission), /catalog\.yaml/);
  assert.deepEqual(plan({mission: '折り紙の作品名を3つ考えてください。'}, taxonomy.agents, live).issues, []);
});
