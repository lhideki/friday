import assert from 'node:assert/strict';
import {syntheticModels} from '../fixtures/synthetic-models.ts';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {conceptId, taxonomy} from '../../src/fleet/taxonomy.ts';
import {loadProvider} from '../../src/models/provider.ts';
import {prepareAttachments} from '../../src/planning/attachments.ts';
import {plan} from '../../src/planning/planner.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {adjustment, counter} from '../fixtures/artifact-fixture.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {decisionResponse, generationReply, type ChatRequest, type ToolRequest} from '../fixtures/research-fixture.ts';

type Part = {type: string; text: string; image_url: string; file_data: string};

const runner = async () => [{ok: true, name: '確認', target: 'T3'}];
const file = (name: string, text: string | Buffer) => ({name, data: Buffer.from(text).toString('base64')});
const png = {
  name: '画面.png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
};
const pdf = file('設計.pdf', '%PDF-1.4\n1 0 obj <</Type /Page>> endobj\n%%EOF');
const text = file('要件.md', 'タスク管理アプリに優先度の絞り込みを実装する。参照記号 FRIDAY_PRIVATE_123。sk-secret123');

test('YAML の分類語彙が一意で、親・別名・担当能力・概算作業を解決できる', () => {
  assert.equal(typeof taxonomy.version, 'string');
  for (const [id, c] of Object.entries(taxonomy.concepts)) {
    for (const term of [id, c.name, ...(c.aliases || [])]) assert.equal(conceptId(term), id);
    for (const target of [c.parent, ...(c.related || [])].filter(id => id != null))
      assert.ok(taxonomy.concepts[target]);
  }
  for (const a of Object.values(taxonomy.agents)) for (const skill of a.skills) assert.ok(conceptId(skill));
  for (const job of Object.values(taxonomy.planning)) {
    assert.ok(taxonomy.modelSkills[job.skill]);
    assert.ok(job.input > 0 && job.output > 0 && job.quality >= 1);
  }
});

test('Auto は班の名前や利用者層と、複数の班への作業分担を区別します', () => {
  for (const mission of [
    '営業班と開発班で分担して計画を作成',
    '班ごとに分担してイベントの計画を作成',
    '営業班と開発班で分担して各部署向けのアプリを作成'
  ])
    assert.equal(plan({mission}).resolved, 'federated', mission);
  assert.equal(plan({mission: '複数の班向けのソフトウェアを作成'}).delivery.kind, 'artifact');
  for (const mission of [
    '認証基盤班向けの案内文を作成',
    '複数の班向けのソフトウェアを作成',
    '各班で利用するアプリを作成'
  ])
    assert.notEqual(plan({mission}).resolved, 'federated', mission);
});

test('題材を変えても同じ操作要件には同じ編成・修正費の係数・利用者評価数を使います', () => {
  const inspect = (subject: string, requirements = '') => {
    const mission = requirements + subject + 'アプリを作成。利用者の観点で評価してください。';
    const p = plan({mission});
    assert.equal(p.delivery.kind, 'artifact');
    assert.deepEqual(p.issues, []);
    const estimate = expectValue(p.budgetEstimate);
    // Input bytes affect individual prices. Compare like-for-like repair
    // allowances, independently of title length and reviewer charges.
    const {T2, T3, T4} = estimate.amounts;
    const cost = Math.max(T2, T3) + T4;
    const reserve = estimate.retry - expectValue(estimate.userReview).amount;
    assert.equal(reserve, Math.ceil(cost * (requirements ? 1.5 : 1)));
    return {
      strategy: p.resolved,
      roles: p.tasks.map(t => t.role),
      features: p.features,
      reviewers: estimate.userReview?.count,
      operations: estimate.changes,
      budget: p.config.budget
    };
  };
  const simple = inspect('タスク管理');
  const operations = '絞り込みと並べ替えを備えた';
  const complex = inspect('タスク管理', operations);
  assert.deepEqual(complex.features.operations, ['filter', 'sort']);
  assert.equal(simple.reviewers, 1);
  assert.equal(complex.reviewers, 2);
  assert.ok(complex.budget > simple.budget);
  for (const topic of ['在庫管理', '美術展の作品案内', '観測データの閲覧', '緊急連絡先の管理']) {
    assert.deepEqual(inspect(topic), simple);
    assert.deepEqual(inspect(topic, operations), complex);
  }
  assert.equal(plan({mission: '在庫管理アプリの仕様書を作成してください。'}).delivery.format, 'text');
  assert.equal(plan({mission: 'タスク管理の仕組みを説明してください。'}).delivery.format, 'text');
  const optOut = plan({mission: '写真の閲覧アプリを作成。保存と絞り込みは不要です。並べ替えは必要です。'});
  assert.deepEqual(optOut.features.operations, ['sort']);
  assert.equal(optOut.budgetEstimate?.changes, 1);
});

test('命題の協調条件・規模と手動の選択を区別し、各構成の実行に必要な予算を見積もる', () => {
  for (const [mission, expected, category] of [
    ['タスク管理アプリの複数案を相互レビュー', 'swarm', 'mission.dev'],
    ['複数の案を並行して調査する', 'swarm', 'mission.study'],
    ['複数の部門が独立して原稿を作成', 'federated', 'mission.document'],
    ['チーム間でタスク管理の案を相互評価する', 'federated', 'mission.dev'],
    ['Independent teams build a web app', 'federated', 'mission.web']
  ]) {
    const p = plan({mission});
    assert.equal(p.category.at(-1), category, mission);
    assert.equal(p.resolved, expected);
    assert.equal(p.suggestedStrategy, expected);
    assert.deepEqual(p.issues, []);
    assert.equal(p.tasks.length, 5);
    assert.equal(p.budgetProjection, null);
    assert.ok(p.budgetEstimate);
    const {initial, amounts, retry, recommended} = p.budgetEstimate;
    assert.equal(
      initial,
      Object.values(amounts).reduce((sum, cost) => sum + cost, 0)
    );
    assert.ok(initial > 0 && retry > 0);
    assert.equal(recommended, Math.ceil((initial + retry) / 100) * 100);
    assert.equal(p.config.budget, recommended);
    assert.equal(expectValue(plan({mission, iterations: 1}).budgetEstimate).retry, 0);
    assert.equal(plan({mission, budget: 4500}).config.budget, 4500);
  }
  for (const [mission, category, kind] of [
    ['既存のタスク管理ツールを比較', 'mission.study', 'document'],
    ['在庫管理アプリを作成', 'mission.dev', 'artifact'],
    ['旅程を提案してください', 'mission.general', 'general']
  ]) {
    const p = plan({mission});
    assert.equal(p.category.at(-1), category, mission);
    assert.equal(p.delivery.kind, kind);
    assert.equal(p.suggestedStrategy, 'hierarchical');
    assert.deepEqual(p.issues, []);
    assert.equal(p.tasks.length, 5);
    assert.ok(p.budgetEstimate);
    assert.equal(p.config.budget, p.budgetEstimate.recommended);
  }
  const manual = plan({mission: '独立した複数チームでタスク管理', strategy: 'hierarchical'});
  assert.equal(manual.suggestedStrategy, 'federated');
  assert.equal(manual.resolved, 'hierarchical');
  assert.deepEqual(manual.issues, []);
  assert.ok(manual.tasks.every(t => !t.duty));
  assert.ok(plan({mission: 'シンプルなタスク管理アプリ'}).config.budget < plan().config.budget);
  assert.equal(plan({mission: 'タスク管理の画面と保存を並行実装'}).resolved, 'hierarchical');
});

test('添付の種類・件数・サイズ・符号化・パスを検査し、外部参照を許可しない', () => {
  for (const invalid of [
    {},
    [null],
    [file('../bad.md', 'data')],
    [file('.env.txt', 'data')],
    [file('a.pdf', 'text')],
    [file('bad.png', 'text')],
    [file('html.svg', '<svg/>')],
    [file('a.exe', 'binary')],
    [file('a.txt', '')],
    [file('a.md', Buffer.from([0xff]))],
    [file('a.txt', 'a\0b')],
    [{name: 'a.txt', data: 'https://example.com'}],
    [file('a.txt', 'a'.repeat(65537))],
    Array(6).fill(text),
    Array(2).fill(file('a.pdf', '%PDF-1.4\n' + 'a'.repeat(4194304) + '%%EOF'))
  ])
    assert.throws(() => prepareAttachments(invalid));
  const files = prepareAttachments([text, png, pdf]);
  assert.deepEqual(
    files.map(f => f.kind),
    ['text', 'image', 'pdf']
  );
  assert.ok(files[0].text != null);
  assert.doesNotMatch(files[0].text, /sk-secret/);
  assert.match(files[0].text, /REDACTED/);
});

test('長いテキスト末尾の要件を自動判定に含め、手動上限は増額しない', t => {
  const r = new Runtime({dir: ':memory:'});
  t.after(() => r.close());
  const attachment = file('長文.md', 'a'.repeat(63000) + '\nタスク管理アプリで優先度の絞り込みを実装');
  const p = r.preview({mission: '添付を参照', attachments: [attachment], budget: 100});
  assert.equal(p.category.at(-1), 'mission.dev');
  assert.ok(p.features.operations?.includes('filter'));
  assert.equal(p.config.budget, 100);
  assert.ok(p.budgetEstimate);
  assert.ok(p.budgetEstimate.recommended > 100);
  assert.ok(p.issues.length);
});

test('実行するまで外部推論なし。添付は必要な担当にのみ渡し、予算・実績・監査を分離する', async t => {
  const calls: {task: string; content: string | Part[]}[] = [];
  const provider = await loadProvider(
    () => 'fixture',
    async (url, init) => {
      if (url.endsWith('/models')) return Response.json({data: [{id: 'gpt-6.2-sol'}, {id: 'gpt-6-luna'}]});
      assert.ok(typeof init.body === 'string');
      if (url.endsWith('/decisions')) {
        assert.doesNotMatch(init.body, /FRIDAY_PRIVATE_123|sk-secret|base64/);
        return Response.json(decisionResponse());
      }
      const body: ChatRequest | (Omit<ToolRequest, 'input'> & {input: string | {content: Part[]}[]}) = JSON.parse(
        init.body
      );
      const {name, schema} = 'text' in body ? body.text.format : body.response_format.json_schema;
      const task = name.split('_')[1];
      const reply =
        task === 'T2' && schema.properties.edits
          ? adjustment
          : (
              {
                ...counter,
                Q1: {note: '技術査読です。'},
                U1: {note: '初回の所見です。'},
                U2: {note: '保存の所見です。'}
              } satisfies Record<string, object> as Record<string, object>
            )[task];
      const content =
        'text' in body
          ? typeof body.input === 'string'
            ? body.input
            : body.input[0].content
          : body.messages[0].content;
      calls.push({task, content});
      return generationReply(url, reply, 100, 50);
    }
  );
  const r = new Runtime({dir: ':memory:', provider, runner});
  t.after(() => r.close());
  const base = r.preview({});
  const options = {mission: '添付の要件を実装してください。', attachments: [text, png, pdf]};
  const preview = r.preview(options);
  assert.deepEqual(preview.issues, []);
  assert.ok(preview.features.operations?.includes('filter'));
  assert.ok(preview.budgetEstimate && base.budgetEstimate);
  assert.ok(preview.budgetEstimate.amounts.T1 > base.budgetEstimate.amounts.T1);
  assert.ok(preview.budgetEstimate.amounts.T2 > base.budgetEstimate.amounts.T2);
  assert.equal(preview.config.budget, preview.budgetEstimate.recommended);
  assert.equal(calls.length, 0);
  const id = r.start(options);
  const s = await r.wait(id);
  assert.equal(s.status, 'completed');
  assert.equal(s.plan.config.budget, preview.config.budget);
  assert.ok(s.qualityHistory?.[0].proposal.actions);
  assert.equal(s.qualityHistory.length, 1, '残額に合わせて同じ画面の改善を一度にまとめます');
  assert.deepEqual(s.qualityHistory[0].proposal.actions.toSorted(), ['touch']);
  assert.ok(s.qualityHistory[0].accepted);
  assert.deepEqual(
    calls
      .slice(7)
      .map(c => c.task)
      .sort(),
    ['Q1', 'T2', 'T4', 'U1', 'U2']
  );
  assert.equal(calls.filter(c => Array.isArray(c.content)).length, 2, '合格後の改善で添付を再送しません');
  assert.equal(calls.filter(c => c.task === 'T2').length, 2);
  for (const c of calls.slice(7)) {
    assert.ok(typeof c.content === 'string');
    assert.doesNotMatch(c.content, /FRIDAY_PRIVATE_123|画面.png|設計.pdf|base64/);
  }
  const get = (id: string) => {
    const content = expectValue(calls.find(c => c.task === id)).content;
    assert.ok(Array.isArray(content));
    return content;
  };
  assert.match(get('T1')[0].text, /FRIDAY_PRIVATE_123/);
  assert.doesNotMatch(get('T1')[0].text, /sk-secret/);
  assert.deepEqual(
    get('T1').map(part => part.type),
    ['input_text', 'input_image', 'input_file']
  );
  assert.equal(get('T1')[1].image_url, 'data:image/png;base64,' + png.data);
  assert.equal(get('T1')[2].file_data, 'data:application/pdf;base64,' + pdf.data);
  assert.equal(get('T2').length, 2);
  assert.deepEqual(get('T2')[1], get('T1')[1]);
  assert.doesNotMatch(get('T2')[0].text, /FRIDAY_PRIVATE_123|設計.pdf/);
  for (const task of ['T3', 'T4', 'Q1', 'U1', 'U2']) {
    const content = expectValue(calls.find(c => c.task === task)).content;
    assert.ok(typeof content === 'string');
    assert.doesNotMatch(content, /FRIDAY_PRIVATE_123|画面.png|設計.pdf|base64/);
  }
  assert.deepEqual(r.inputs(id), []);
  for (const record of [preview, r.read(id)]) {
    const serialized = JSON.stringify(record);
    for (const secret of [png.data, pdf.data, text.data, 'FRIDAY_PRIVATE_123', 'sk-secret'])
      assert.ok(!serialized.includes(secret));
  }
  assert.equal(s.plan.features.operations?.includes('filter'), true);
  assert.match(r.textFiles(id, 1, 1)['artifact.txt'], /id="count"/);
  const final = r.textFiles(id, 1, s.iteration);
  assert.match(final['artifact.txt'], /来場者数/);
  assert.equal(final['artifact.txt'].split('<script>')[1], r.textFiles(id, 1, 1)['artifact.txt'].split('<script>')[1]);
  assert.match(final['artifact.txt'], /min-height:48px/);
  assert.ok(!s.artifactFacts);
});

test('添付形式に適合する担当だけ選び、候補不足なら保留する', async t => {
  syntheticModels(t, 'plain', 'vision');
  const cheap = {id: 'plain', quality: 3, input: 1, output: 1};
  const vision = {...cheap, id: 'vision', input: 2, inputs: ['text', 'image']};
  const provider = {
    catalog: {source: 'fixture', live: true, models: [cheap, vision]},
    complete: async () => assert.fail('unexpected inference')
  };
  const r = new Runtime({dir: ':memory:', provider, runner});
  t.after(() => r.close());
  const p = r.preview({attachments: [png]});
  assert.deepEqual(
    p.tasks.map(t => t.model),
    ['vision', 'vision', 'plain', 'plain', 'code']
  );
  const s = r.state(r.start({attachments: [pdf]}));
  assert.equal(s.status, 'blocked');
  assert.match(s.plan.issues.join(','), /PDF/);
  assert.deepEqual(r.inputs(s.id), []);
});

test('一時停止・再起動・再編成で添付を維持し、終了時に削除する', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'friday-refs-'));
  const first = new Runtime({dir, pace: 15, runner});
  const id = first.start({mission: '添付の通りに実装', attachments: [text, png], budget: 100000});
  first.control(id, 'pause');
  assert.equal((await first.wait(id)).status, 'paused');
  first.close();
  const r = new Runtime({dir, runner});
  t.after(() => r.close());
  assert.equal(r.inputs(id).length, 2);
  r.control(id, 'steer', '並べ替えを追加');
  r.control(id, 'resume');
  const s = await r.wait(id);
  assert.equal(s.status, 'completed');
  assert.ok(s.plan.features.operations?.includes('sort'));
  assert.equal(s.plan.features.operations?.includes('filter'), true);
  assert.equal(s.plan.config.budget, 100000);
  assert.deepEqual(r.inputs(id), []);
});

test('CLI の計画は添付で自動編成し、本文を表示しない', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'friday-plan-')), 'test 1.md');
  writeFileSync(path, 'FRIDAY_PRIVATE_123 複数の部門で要件を整理');
  const out = execFileSync(process.execPath, ['src/cli/cli.ts', 'plan', '--mock', '作業の分担', '--file=' + path], {
    encoding: 'utf8'
  });
  assert.match(out, /federated/);
  assert.match(out, /割当 T1 .*T2 .*T3 .*T4 /);
  assert.doesNotMatch(out, /FRIDAY_PRIVATE_123/);
});
