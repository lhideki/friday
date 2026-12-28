import assert from 'node:assert/strict';
import type {TestContext} from 'node:test';
import {test} from 'node:test';
import {agentJournal} from '../../src/agents/agent-journal.ts';
import {fleetCheck} from '../../src/cli/fleet-check.ts';
import {resolveTables} from '../../src/tools/computation/data-sources.ts';
import {verifyTools} from '../../src/tools/computation/execute.ts';
import {metricRequest, predictionData} from '../../src/tools/computation/prediction/data.ts';
import {compare, json, partition} from '../../src/tools/computation/prediction/experiment.ts';
import {answerMarkdown} from '../../src/workflows/writing.ts';
import {readTable} from '../../src/tools/computation/tabular.ts';
import type {Files, PredictionMetrics, RuntimeOptions} from '../../src/contracts/index.ts';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {validate} from '../../src/planning/assignments.ts';
import {prepareAttachments} from '../../src/planning/attachments.ts';
import {plan} from '../../src/planning/planner.ts';
import {resolveWork} from '../../src/planning/work-graph.ts';
import {markdown} from '../../src/reporting/report-export.ts';
import {exportSnapshot} from '../../src/reporting/report-files.ts';
import {askReport} from '../../src/reporting/report-questions.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {project} from '../../web/fleet/observatory.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';
import {useLocalData} from '../fixtures/local-data.ts';

useLocalData();

const mission = '検証標本のデータセットで最高性能を目指してください。';
const file = (name: string, content: string | Buffer) => ({name, data: Buffer.from(content).toString('base64')});
function tables() {
  const train = Array.from({length: 60}, (_, i) => [i + 1, i % 7, i % 2 ? 'south' : 'north', i % 2].join(','));
  return [
    file('unknown.csv', 'id,index,zone,upgraded\n' + train.join('\n')),
    file('future.csv', 'zone,id,index\nsouth,61,2\nnorth,62,4\nnorth,63,5\nsouth,64,1')
  ];
}
function runtime(t: TestContext, opts: RuntimeOptions = {}) {
  const r = new Runtime({dir: ':memory:', ...opts});
  t.after(() => r.close());
  return r;
}
const brief = '添付の表で二値分類を行い、予測してください。';
const parse = (files: Files, name: string) => readTable({name, text: files[name]});

test('予算ありの計算では技術と利用者の担当が独立して集計値を検討し、Manager が両方を受け取ります', async t => {
  for (const strategy of ['hierarchical', 'single']) {
    const {provider, chats, decisions} = await fakeProvider(undefined, {
      T1: {technical: '汎化への影響を評価します。', user: '運用時の誤読に注意します。'},
      Q1: {note: '別の集団でも検証してください。'},
      U1: {note: '予測と観測を区別します。'},
      T4: {note: '追加の検証用データを確保します。'}
    });
    const complete = provider.complete.bind(provider);
    const {promise, resolve} = Promise.withResolvers<void>();
    const waiting = new Set();
    provider.complete = async req => {
      assert.ok(req.task != null);
      if (['Q1', 'U1'].includes(req.task)) {
        waiting.add(req.task);
        if (waiting.size === 2) resolve();
        let timer;
        try {
          await Promise.race([
            promise,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(Error('担当の起動待ち')), 2000);
            })
          ]);
          await new Promise(r => setTimeout(r, 12));
        } finally {
          clearTimeout(timer);
        }
      }
      return complete(req);
    };
    const r = runtime(t, {provider});
    const s = await r.wait(r.start({mission: brief, attachments: tables(), strategy, dynamicTools: false}));
    assert.equal(s.status, 'completed', s.plan.issues.join());
    const files = r.textFiles(s.id, 1, 1);
    const trace = fleetCheck(r.db, s.id);
    assert.ok(trace);
    assert.deepEqual(trace.issues, []);
    assert.equal(s.plan.delivery.assisted, true);
    assert.ok(s.cost > 0 && s.cost <= s.plan.config.budget);
    assert.doesNotMatch(JSON.stringify({chats, decisions}), /south|north|unknown.csv|upgraded|future.csv/);
    const prompt = (id: string) => expectValue(chats.find(c => c.task === id)).prompt;
    assert.match(prompt('T4'), /"validation":/);
    assert.match(files['answer.md'], /追加の検証用データ/);
    const response = askReport(r.db, s.id, {at: s.seq, question: 'AIエージェント同士で並列処理はできましたか？'});
    assert.deepEqual(response.consulted, ['Observer']);
    assert.ok(response.sources.every(seq => seq <= s.seq));
    assert.match(askReport(r.db, s.id, {at: s.seq, question: '次の一手は？'}).answer, /追加の検証用データ/);
    if (strategy === 'single') {
      assert.match(response.answer, /単一構成/);
      assert.deepEqual(
        chats.map(t => t.task),
        ['T1', 'T4']
      );
      assert.ok(trace.workers.every(w => w.calls.length === 1));
      continue;
    }
    assert.match(response.answer, /生成 API では最大 2 個体/);
    assert.match(response.answer, /ローカル計算 では最大 2 個体/);
    assert.match(prompt('Q1'), /汎化への影響/);
    assert.doesNotMatch(prompt('Q1'), /運用時の誤読/);
    assert.match(prompt('U1'), /運用時の誤読/);
    assert.doesNotMatch(prompt('U1'), /汎化への影響/);
    assert.match(prompt('T4'), /別の集団でも検証/);
    assert.match(prompt('T4'), /予測と観測/);
    assert.ok(trace.receipts.filter(r => r.kind === 'assessment' && r.target === 'T4').length === 2);
    assert.equal(trace.peak, 2);
    assert.ok(trace.parallelMs > 0);
    const group = trace.workers.find(w => w.peak === 2);
    assert.ok(group);
    assert.equal(new Set(group.calls.map(c => c.thread)).size, 2);
    assert.match(files['answer.md'], /別の集団でも検証/);
    assert.ok(s.report);
    assert.ok(
      expectValue(agentJournal(r.db, s.report).members.find(m => m.id === 'reviewer')).entries.some(e =>
        e.text.includes('別の集団')
      )
    );
  }
});

test('学習担当への個別介入で選択基準を変更し、既存の正解率や追加報告と区別します', async t => {
  assert.equal(metricRequest('適合率も報告してください。'), undefined);
  assert.equal(metricRequest('再現率を最大化してください。'), 'recall');
  assert.equal(metricRequest('優先する評価指標は適合率です。'), 'precision');
  assert.equal(metricRequest('optimize for F1'), 'f1');
  const r = runtime(t, {pace: 5});
  const id = r.start({mission: brief, attachments: tables()});
  r.control(id, 'pause');
  assert.equal((await r.wait(id)).status, 'paused');
  assert.throws(() => r.control(id, 'steer', '再現率を優先してください。', 'profiler'), /学習担当/);
  assert.throws(() => r.control(id, 'steer', '更新してください。', 'trainer'), /評価指標/);
  r.control(id, 'steer', 'F1を優先してください。', 'trainer');
  r.control(id, 'resume');
  const s = await r.wait(id);
  assert.equal(s.status, 'completed');
  assert.equal(s.rev, 2);
  const files = r.textFiles(id, 2, s.iteration);
  assert.equal(JSON.parse(files['metrics.json']).metric, 'f1');
  assert.match(files['answer.md'], /F1を優先/);
  assert.equal(s.cost, 0);
});

test('自由な命題で Manager が作業を分解し、承認済みの役割にだけ所見や原稿を渡します', async t => {
  for (const flow of ['analysisFirst', 'draftFirst', 'independent']) {
    const delegation = {flow, production: '参加者に研修日程を提示します。', analysis: '習熟度と制約を照合します。'};
    const sections = [{heading: '実習', body: '初稿の演習課題です。'}];
    const {provider, chats} = await fakeProvider(undefined, {
      T1: {title: '研修', summary: '手順の検討', points: ['期間'], criteria: ['演習時間を明記します。'], delegation},
      T2: {sections},
      T3: {points: ['先輩に相談できる環境を整えます。']},
      T4: {title: '研修概要', summary: '研修の概要です。', sections: [{heading: '実習', body: '演習は45分です。'}]}
    });
    const r = runtime(t, {provider});
    const s = await r.wait(r.start({mission: '新入社員向けの研修内容と案内を考えてください。'}));
    assert.equal(s.status, 'completed');
    assert.deepEqual(validate(s.plan.tasks), []);
    const text = (id: string) => expectValue(chats.find(c => c.task === id)).prompt;
    assert.match(text('T2'), /参加者に研修日程/);
    assert.match(text('T3'), /習熟度と制約/);
    assert.equal(text('T2').includes('先輩に相談'), flow === 'analysisFirst');
    assert.equal(text('T3').includes('初稿の演習課題'), flow === 'draftFirst');
    assert.equal(s.batches.T2 === s.batches.T3, flow === 'independent');
    assert.ok(s.plan.tasks.some(t => t.role === 'Reviewer'));
    assert.ok(s.cost + s.reserved <= s.plan.config.budget);
    assert.doesNotMatch(JSON.stringify(r.read(s.id)), /習熟度と制約/);
    assert.deepEqual(
      s.plan.tasks.filter(t => t.webSearch),
      []
    );
  }
});

test('入力と要求成果から必要な能力だけを逆引きし、別の題材でも同じ能力を選びます', () => {
  const ops = [
    {cap: 'a', files: ['raw']},
    {cap: 'b', needs: ['raw'], files: ['values', 'metric']},
    {cap: 'c', needs: ['raw'], files: ['check']},
    {cap: 'd', files: ['unused']}
  ];
  assert.deepEqual(
    resolveWork(['values', 'check', 'metric'], ops).map(o => o.cap),
    ['a', 'b', 'c']
  );
  assert.throws(() => resolveWork(['secret'], ops), /能力/);
  assert.throws(
    () =>
      resolveWork(
        ['x'],
        [
          {needs: ['y'], files: ['x']},
          {needs: ['x'], files: ['y']}
        ]
      ),
    /循環/
  );
  assert.throws(() => resolveWork(['raw'], [...ops, ops[0]]), /競合/);
  const base = plan({mission});
  const custom = plan({mission: brief, attachments: prepareAttachments(tables())});
  assert.deepEqual(
    base.tasks.map(t => t.cap),
    custom.tasks.map(t => t.cap)
  );
  assert.equal(base.delivery.resource, 'sample-rows');
  assert.equal(custom.delivery.resource, undefined);
  assert.deepEqual(expectValue(base.tasks.find(t => t.cap === 'cap.predict')).deps, ['T2']);
  const profile = plan({mission: '検証標本の欠損率を調べてください。'});
  assert.equal(profile.tasks.length, 4);
  assert.ok(!profile.tasks.some(t => t.cap === 'cap.predict'));
  const registry = structuredClone(taxonomy.agents);
  registry.trainer.allow = registry.trainer.allow.filter(n => n !== 'oof.csv');
  assert.match(plan({mission}, registry).issues.join(), /書込権限/);
  for (const request of [
    '検証標本 という映画のあらすじを教えて',
    '検証標本の通過予測の手順を説明して',
    '検証標本で予測するPythonコードを書いてください',
    '予測結果を表示するアプリを作ってください',
    '以下の文章を英訳してください。\n' + mission,
    '最高性能のパソコンの選び方を教えてください'
  ])
    assert.notEqual(plan({mission: request}).delivery.kind, 'computation', request);
});

test('任意の列名の二表で学習し、検証用の証拠と個別予測を照合します', async t => {
  const r = runtime(t);
  const attachments = tables();
  const s = await r.wait(r.start({mission: brief, attachments, budget: 0}));
  assert.equal(s.status, 'completed', s.plan.issues.join());
  assert.ok(s.reports.length >= 8 && s.reports.every(c => c.ok));
  const files = r.textFiles(s.id, 1, 1);
  assert.equal(files['submission.csv'], 'id,upgraded\n61,1\n62,0\n63,0\n64,1\n');
  assert.equal(JSON.parse(files['metrics.json']).validation.accuracy, 1);
  assert.deepEqual(r.inputs(s.id), []);
  assert.doesNotMatch(JSON.stringify(r.read(s.id)), /south|north/);
  const verify = (changed: Files) => verifyTools(s.plan, {...files, ...changed}, prepareAttachments(attachments));
  assert.ok(verify({}).every(c => c.ok));
  // Old, already saved computation artifacts must verify byte-for-byte,
  // including when a paused run is resumed immediately before verification.
  const legacy = JSON.parse(files['answer.json']);
  delete legacy.markdownVersion;
  assert.ok(verify({'answer.json': json(legacy), 'answer.md': answerMarkdown(legacy)}).every(c => c.ok));
  assert.ok(verify({'answer.json': json({...legacy, markdownVersion: 3})}).some(c => !c.ok));
  const corruptions: Files[] = [
    {'submission.csv': files['submission.csv'].replace('61,1', '62,1')},
    {'submission.csv': files['submission.csv'].replace('64,1', '64,0')},
    {'predictions.csv': files['predictions.csv'].replace(/61,1,.*/, '61,1,4')},
    {'oof.csv': files['oof.csv'].replace(/\n\d+,/, '\n999,')},
    {'validation.csv': files['validation.csv'].split('\n').slice(0, -2).join('\n')},
    {'metrics.json': '{}'},
    {'cv-results.csv': 'x'},
    {'answer.md': '精度100%'}
  ];
  for (const bad of corruptions)
    assert.ok(
      verify(bad).some(c => !c.ok),
      Object.keys(bad)[0]
    );
});

test('入力なし・正解列の混入・重複や危険な識別子は保留し、登録データへの置き換えを防ぎます', t => {
  const r = runtime(t);
  const mission = '検証標本のデータセットで二値分類を行ってください。';
  const [train, testFile] = tables();
  for (const attachments of [
    [train],
    [train, train],
    [train, file('data.csv', 'zone,id,index\nsouth,1,5')],
    [train, file('data.csv', 'zone,id,index\nsouth,=1,5')],
    [file('train.csv', 'x,y\n1,2'), file('test.csv', 'x\n1')],
    [train, testFile, file('more.md', 'text')]
  ]) {
    const p = r.preview({mission, attachments});
    assert.equal(p.delivery.resource, undefined);
    assert.ok(p.issues.length > 0);
    assert.equal(r.state(r.start({mission, attachments})).status, 'blocked');
  }
  const uploaded = r.preview({mission, attachments: [testFile, train]});
  assert.deepEqual(uploaded.issues, []);
  assert.equal(uploaded.delivery.resource, undefined);
});

test('候補の評価に最終評価用の特徴量や予測対象を使いません', () => {
  const input = resolveTables(undefined, prepareAttachments(tables()), brief);
  const data = predictionData(input);
  const original = compare(data, 3);
  const adaptive = {...data, spec: {...data.spec, searchPatience: 2}};
  const search = compare(adaptive, 3);
  const {holdout} = partition(data);
  for (const row of [...holdout, ...data.unlabeled]) row.fields = {zone: 'unseen', index: '999'};
  assert.deepEqual(compare(data, 3), original);
  assert.deepEqual(compare(adaptive, 3), search);
  assert.equal(JSON.parse(original['candidates.json']).results.length, 5);
  assert.equal(JSON.parse(compare(data, 1)['candidates.json']).results.length, 3);
});

test('外部モデルなしでも手動上限で予測候補を探索し、使用料は発生しません', async t => {
  const r = runtime(t);
  const s = await r.wait(r.start({mission: brief, attachments: tables(), strategy: 'market', budget: 1000000}));
  assert.equal(s.status, 'completed');
  assert.ok(s.plan.local && s.plan.config.adaptive);
  assert.equal(s.cost + s.reserved + s.input + s.output, 0);
  const m: PredictionMetrics = JSON.parse(r.textFiles(s.id, 1, 1)['metrics.json']);
  assert.ok(m.search);
  assert.match(m.search.stop, /上限|続けて/);
  assert.ok(!r.read(s.id).events.some(e => e.type === 'model_call'));
});

test('指定の命題で実測し、選択用成績と未使用データでの成績を分けて報告します', async t => {
  const {provider, chats, decisions, searches} = await fakeProvider();
  const r = runtime(t, {provider});
  const s = await r.wait(r.start({mission, budget: 0}));
  assert.equal(s.status, 'completed');
  assert.equal(s.plan.local, true);
  assert.ok(s.plan.budgetEstimate);
  assert.equal(s.plan.budgetEstimate.recommended, 0);
  assert.equal(s.cost + s.reserved + s.input + s.output, 0);
  assert.equal(chats.length + decisions.length + searches.length, 0);
  const files = r.textFiles(s.id, 1, 1);
  const m: PredictionMetrics = JSON.parse(files['metrics.json']);
  assert.equal(m.train, 240);
  assert.equal(m.test, 52);
  assert.equal(m.validation.count + m.development, 240);
  assert.equal(m.validation.count, 48);
  assert.equal(m.validation.correct, m.validation.tp + m.validation.tn);
  assert.ok(m.validation.accuracy > m.baseline.accuracy);
  assert.equal(
    expectValue(m.candidates.find(c => c.id === m.selected)).correct,
    Math.max(...m.candidates.map(c => c.correct))
  );
  assert.equal(m.predictions.positive + m.predictions.negative, 52);
  const submission = parse(files, 'submission.csv');
  assert.deepEqual(submission.columns, ['RowKey', 'Flag']);
  assert.deepEqual(
    submission.rows.map(r => r[0]),
    Array.from({length: 52}, (_, i) => String(241 + i))
  );
  const {report, files: published} = expectValue(exportSnapshot(r.db, s.id));
  const md = markdown(report, published);
  for (const text of ['交差検証', '最終評価', '52', 'submission.csv', '予測用データの正解率', '未確認'])
    assert.ok(md.includes(text), text);
  assert.doesNotMatch(md, /モック|下書き|文書の形式/);
  assert.ok(report.brief?.downloads?.some(d => d.file === 'submission.csv'));
  const ask = (question: string) => askReport(r.db, s.id, {at: s.seq, question});
  assert.match(ask('精度とF1は？').answer, /F1/);
  assert.match(ask('どのモデルを採用した？').answer, /候補/);
  assert.match(ask('テストデータの精度は？').answer, /未確認/);
  assert.match(ask('何件予測しましたか？').answer, /52/);
  assert.deepEqual(ask('予測結果は？').consulted, []);
  const who = ask('Model Analyst等、事前に定義していないRoleのAIエージェントが参加しているのはなぜですか?');
  assert.match(who.answer, /predictor.*Analyst \/ 分析担当.*T3.*cap\.predict.*ローカル計算/);
  assert.doesNotMatch(who.answer, /予定は code|Model Analyst/);
  assert.match(ask('Data Analyst と Model Analyst の役割は？').answer, /profiler.*Analyst \/ 分析担当.*cap\.profile/);
  assert.match(ask('Model Analyst の費用は？').answer, /0 トークン.*\$0\.000000/);
  assert.match(ask('predictor のモデルは？').answer, /LLM は呼び出しません/);
  assert.match(ask('担当間の連携と並列処理の状況は？').answer, /生成 API の呼び出しはありません/);
  const journal = agentJournal(r.db, report);
  assert.ok(expectValue(journal.members.find(m => m.id === 'predictor')).entries.some(e => e.text.includes('52')));
  const replay = project(s.plan, r.read(s.id).events);
  assert.ok(!replay.nodes.undefined);
  assert.ok(expectValue(replay.pipes.find(p => p.id === 'ui-data')).transfers.length);
});

test('独立した複数の計測を並列に委譲し、単一構成では順番に実行します', async t => {
  const r = runtime(t);
  for (const strategy of ['hierarchical', 'single']) {
    const mission = '文章の文字数と頻出語を調べてください。\n原文：晴れ。晴れ。雨。';
    const s = await r.wait(r.start({mission, strategy}));
    assert.equal(s.status, 'completed');
    const files = r.textFiles(s.id, 1, 1);
    assert.match(files['counts.csv'], /"8"/);
    assert.match(files['frequency.csv'], /"晴れ","2"/);
    assert.equal(s.batches.T2 === s.batches.T3, strategy === 'hierarchical');
    assert.equal(s.plan.formation.instances.filter(i => i.addressable).length, strategy === 'single' ? 1 : 3);
    assert.equal(
      s.plan.tasks.some(t => t.cap === 'cap.fit'),
      false
    );
  }
});

test('単語がない場合も0件の計測として報告し、学習できない一定値の列は課金前に検出します', async t => {
  const r = runtime(t);
  const s = await r.wait(r.start({mission: '次の文章の頻出語を調べてください。\n原文：…。！？'}));
  assert.equal(s.status, 'completed');
  assert.match(r.textFiles(s.id, 1, 1)['answer.md'], /合計 0 語/);
  const fixed = ['id,index,upgraded', ...Array.from({length: 30}, (_, i) => [i + 1, 2, i % 2].join(','))];
  const p = r.preview({
    mission: brief,
    attachments: [file('train.csv', fixed.join('\n')), file('test.csv', 'id,index\n32,1')]
  });
  assert.match(p.issues.join(), /変化がありません/);
});

test('同一データで複数の成果を求めたときは依存と合流を追加し、キャンセルで確定を止めます', async t => {
  const r = runtime(t);
  const input = {mission: '添付の表で二値分類を実行し、欠損率も確認してください。', attachments: tables()};
  const s = await r.wait(r.start(input));
  assert.equal(s.status, 'completed');
  assert.ok(s.done.includes('X1'));
  assert.equal(s.batches.T2, s.batches.X1);
  assert.ok(r.textFiles(s.id, 1, 1)['profile.csv']);
  const view = project(s.plan, r.read(s.id).events);
  assert.ok(view.nodes.advisor);
  const id = r.start({mission, iterations: 6});
  while (!r.active.get(id)?.batches?.T2 && r.active.has(id)) await new Promise(resolve => setTimeout(resolve, 5));
  r.control(id, 'cancel');
  const stopped = await r.wait(id);
  assert.equal(stopped.status, 'cancelled');
  assert.ok(!r.textFiles(id, 1, 1)['submission.csv']);
  assert.equal(stopped.cost + stopped.reserved, 0);
});
