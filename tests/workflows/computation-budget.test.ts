import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {TestContext} from 'node:test';
import test from 'node:test';
import {fleetCheck} from '../../src/cli/fleet-check.ts';
import {verifyTools} from '../../src/tools/computation/execute.ts';
import type {MissionInput, PredictionMetrics, Provider, Search} from '../../src/contracts/index.ts';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {prepareAttachments} from '../../src/planning/attachments.ts';
import {markdown} from '../../src/reporting/report-export.ts';
import {exportSnapshot} from '../../src/reporting/report-files.ts';
import {answerWithLanguage, askReport} from '../../src/reporting/report-questions.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';
import {useLocalData} from '../fixtures/local-data.ts';

useLocalData();

const mission = '添付の表で二値分類を行い、予測してください。';
const file = (name: string, text: string) => ({name, data: Buffer.from(text).toString('base64')});
const rows = Array.from({length: 80}, (_, i) =>
  [i + 1, i % 7, i % 4 ? 'private-area' : '', Number(i % 11 < 4)].join(',')
);
const attachments = [
  file('labeled.csv', 'id,index,region,renewal\n' + rows.join('\n')),
  file('future.csv', 'id,index,region\n92,3,private-area\n93,5,north')
];
const cap = 1_000_000;
const text = {
  mission: '文章の文字数と頻出語を調べて考察してください。\n原文：nonpublic nonpublic local',
  attachments: []
};

const reviewProvider = () =>
  fakeProvider(undefined, {
    T1: {technical: '偏りを確認します。', user: '誤判定に注意します。'},
    T4: {note: '異なる期間の検証を推奨します。'}
  });

async function setup(t: TestContext) {
  const mock = await reviewProvider();
  const r = new Runtime({dir: ':memory:', provider: mock.provider});
  t.after(() => r.close());
  const run = async (options: MissionInput = {}) => {
    // Replaying a pre-shell approval must preserve its original local fits.
    const state = await r.wait(r.start({mission, attachments, budget: cap, dynamicTools: false, ...options}));
    assert.equal(state.status, 'completed', state.plan.issues.join());
    const {events} = r.read(state.id);
    assert.ok(events.every(e => e.total + e.reserved <= state.plan.config.budget && e.reserved >= 0));
    assert.equal(
      state.cost,
      events.filter(e => e.type === 'usage').reduce((sum, e) => sum + expectValue(e.cost), 0)
    );
    assert.equal(state.reserved, 0);
    return {state, events, files: r.textFiles(state.id, state.rev, state.iteration)};
  };
  return {r, run, ...mock};
}

test('予測の残予算で候補と検査を増やし、検算した新しい集計だけをレポートに追加します', async t => {
  const {r, run, chats, decisions, searches} = await setup(t);
  const {state: s, events, files} = await run({iterations: 3});
  assert.ok(s.plan.observer && s.qualityHistory);
  assert.equal(s.plan.observer.extendedSearch, true);
  assert.equal(s.iteration, 3);
  assert.deepEqual(
    s.qualityHistory.map(h => h.proposal.actions),
    [['stability', 'missing'], ['mistakes']]
  );
  assert.equal(s.reports.length, 12);
  assert.ok(s.reports.every(c => c.ok));
  assert.ok(s.qualityHistory.every(entry => entry.accepted && entry.cost > 0 && entry.cost <= entry.ceiling));
  assert.deepEqual(expectValue(fleetCheck(r.db, s.id)).issues, []);
  for (const id of ['T1', 'T2', 'T3', 'X1'])
    assert.equal(events.filter(e => e.type === 'start' && e.task === id).length, 1);
  const increases = events.filter(e => e.phase === 'enhancement' && e.type === 'retry');
  assert.deepEqual(
    increases.map(e => e.affected),
    [
      ['Q1', 'T4', 'T5'],
      ['U1', 'T4', 'T5']
    ]
  );
  for (const e of increases) {
    const quote = events.findLast(m => m.seq < e.seq && m.phase === 'enhancement' && m.estimate);
    assert.ok(quote?.estimate);
    assert.equal(quote.role, 'Manager');
    assert.ok(e.budgetAudit);
    assert.equal(e.budgetAudit.role, 'Observer');
    assert.equal(e.budgetAudit.decision, 'approve');
    assert.equal(quote.estimate.ceiling, e.budgetAudit.required);
  }
  const first = r.textFiles(s.id, 1, 1);
  const metrics: PredictionMetrics = JSON.parse(files['metrics.json']);
  assert.equal(metrics.candidates.length, 7);
  assert.equal(
    expectValue(metrics.candidates.find(c => c.id === metrics.selected)).accuracy,
    Math.max(...metrics.candidates.map(c => c.accuracy))
  );
  for (const key of ['metrics.json', 'submission.csv', 'validation.csv', 'oof.csv', 'predictions.csv'])
    assert.equal(files[key], first[key]);
  assert.doesNotMatch(first['answer.md'], /分割ごとの安定性|開発時の誤判定/);
  const snapshot = exportSnapshot(r.db, s.id);
  assert.ok(snapshot);
  const report = markdown(snapshot.report, snapshot.files);
  for (const label of ['分割ごとの安定性', '開発時の誤判定', '欠損の偏り']) assert.ok(report.includes(label));
  assert.equal(searches.length, 0);
  assert.doesNotMatch(JSON.stringify({chats, decisions}), /labeled\.csv|future\.csv|private-area|north|region|renewal/);
  const second = (id: string) => chats.filter(c => c.task === id)[1].prompt;
  assert.match(second('Q1'), /分割ごとの安定性/);
  assert.doesNotMatch(second('Q1'), /開発時の誤判定/);
  assert.match(second('U1'), /開発時の誤判定/);
  assert.doesNotMatch(second('U1'), /分割ごとの安定性/);
  const ask = (question: string) => askReport(r.db, s.id, {at: s.seq, question}).answer;
  assert.match(ask('追加候補の効果は？'), /上回る追加候補はありません/);
  assert.match(ask('交差検証のばらつきは？'), /ポイント/);
  assert.match(ask('見逃しは？'), /開発用/);
  assert.match(ask('欠損率は？'), /全セル/);
  assert.match(ask('追加費用はいくらですか？'), /反復 3/);
  const spending = ask('予算は積極的に使いましたか？');
  assert.match(spending, /合格後の追加作業 2 回/);
  assert.match(spending, /見逃しと誤検出/);
  const modified = {'answer.json': files['answer.json'].replace('ポイント', '件')};
  assert.ok(verifyTools(s.plan, {...files, ...modified}, prepareAttachments(attachments)).some(c => !c.ok));
});

test('追加査読をまとめても、許可された Web 検索を増やさず、個別行を送信しません', async t => {
  const {run, searches, chats, decisions} = await setup(t);
  const {state: s, events} = await run({
    iterations: 2,
    mission: '添付の表で二値分類を行い、公式資料をWeb検索して予測してください。'
  });
  assert.equal(s.searchLimit, 1);
  assert.equal(searches.length, 1);
  assert.ok(s.qualityHistory);
  assert.equal(s.qualityHistory.length, 1);
  assert.ok(s.qualityHistory[0].accepted);
  assert.deepEqual(s.qualityHistory[0].proposal.targets, ['Q1', 'U1']);
  assert.deepEqual(
    events.filter(e => e.iteration === 2 && e.type === 'start').map(e => e.task),
    ['Q1', 'U1', 'T4', 'T5']
  );
  assert.doesNotMatch(JSON.stringify({chats, decisions, searches}), /labeled\.csv|private-area|north|region|renewal/);
});

test('手動予算で開発時の誤りから次の試行を選び、最良値と終了理由を再現してレポートに残します', async t => {
  const {r, run, chats, decisions, searches} = await setup(t);
  const {
    state: s,
    events,
    files
  } = await run({
    mission: '検証標本のデータセットでF1を優先して最高性能を目指してください。',
    attachments: [],
    strategy: 'swarm'
  });
  const m: PredictionMetrics & {search: Search} = JSON.parse(files['metrics.json']);
  const {trials, stop} = m.search;
  assert.ok(s.plan.config.adaptive && s.iteration > 3);
  assert.ok(trials.some(t => t.accepted));
  assert.deepEqual(
    events.filter(e => e.trial).map(e => e.trial),
    trials
  );
  assert.ok(s.plan.observer && s.qualityHistory);
  const patience = s.plan.observer.budgetPolicy.manualPatience;
  assert.ok(trials.slice(-patience).every(t => !t.accepted));
  assert.match(stop, /続けて/);
  let best = Math.max(...m.candidates.filter(c => !c.adaptive).map(c => c.f1));
  for (const row of trials) {
    assert.equal(row.before, best);
    assert.equal(row.accepted, row.value > best);
    assert.equal(row.value, expectValue(m.candidates.find(c => c.id === row.id)).f1);
    best = Math.max(best, row.value);
  }
  const chosen = m.candidates.find(c => c.id === m.selected);
  assert.ok(chosen != null);
  assert.equal(chosen.f1, best);
  assert.equal(m.threshold, chosen.threshold);
  assert.equal(m.validation.count, 48);
  assert.equal(m.predictions.count, 52);
  assert.ok(s.reports.every(c => c.ok));
  assert.ok(
    expectValue(s.plan.improvements).includes('disagreement') && expectValue(s.plan.improvements).includes('boundary')
  );
  assert.ok(s.qualityHistory.every(entry => entry.accepted && entry.cost <= entry.ceiling));
  assert.equal(new Set(s.plan.improvements).size, s.qualityHistory.length);
  assert.deepEqual(expectValue(fleetCheck(r.db, s.id)).issues, []);
  assert.equal(searches.length, 0);
  assert.doesNotMatch(JSON.stringify({chats, decisions}), /RowKey|Flag|LocalLevel|LocalBand|LocalIndex/);
  const ask = (question: string) => askReport(r.db, s.id, {at: s.seq, question}).answer;
  assert.ok(ask('自己改善の結果は？').includes(stop));
  assert.match(ask('次点とは何件で判定が違いましたか？'), /開発用/);
  assert.match(ask('しきい値に近い予測は？'), /0\.05/);
  const snapshot = exportSnapshot(r.db, s.id);
  assert.ok(snapshot);
  const report = markdown(snapshot.report, snapshot.files);
  for (const label of ['自己改善の結果', '見送り', '上位候補の判定の違い', '判定値に近い予測'])
    assert.ok(report.includes(label));
  for (const change of [
    m => (m.threshold = 0),
    m => (m.search.trials[0].accepted = !m.search.trials[0].accepted),
    m => (m.search.stop = '改ざん')
  ] satisfies ((item: typeof m) => void)[]) {
    const copy = structuredClone(m);
    change(copy);
    const checks = verifyTools(s.plan, {...files, 'metrics.json': JSON.stringify(copy)}, []);
    assert.ok(checks.some(c => !c.ok && c.target === 'T2'));
  }
});

test('予算不足・反復上限・追加査読の辞退を守り、単一構成なら総合担当だけが再検討します', async t => {
  const {run} = await setup(t);
  const small = await run({budget: 15000});
  assert.equal(small.state.iteration, 1);
  const adjustment = small.events.find(e => e.intervention?.action === 'effort')?.intervention;
  assert.equal(adjustment?.task, 'T4');
  assert.ok(adjustment && adjustment.before.shortfall > 0 && adjustment.after?.shortfall === 0);
  assert.ok(
    small.events.some(
      e => e.type === 'effort_change' && e.task === 'T4' && e.previousEffort === 'high' && e.effort === 'low'
    )
  );
  assert.ok(!small.events.some(e => e.type === 'model_change' && e.task === 'T4'));
  assert.ok(small.state.qualityStop != null);
  assert.match(small.state.qualityStop, /残予算/);
  assert.ok(small.events.some(e => e.type === 'quality_skipped' && expectValue(e.budgetAudit).shortfall > 0));
  const metrics: PredictionMetrics = JSON.parse(small.files['metrics.json']);
  assert.equal(metrics.candidates.filter(c => !c.adaptive).length, 5);
  assert.ok(metrics.search);
  assert.ok(metrics.search.trials.length > 0);
  const one = await run({iterations: 1});
  assert.equal(one.state.iteration, 1);
  assert.ok(one.state.qualityStop != null && one.state.plan.observer);
  assert.match(one.state.qualityStop, /反復上限/);
  assert.equal(one.state.plan.observer.extendedSearch, false);
  const denied = await run({mission: mission + '追加査読は不要です。'});
  assert.equal(denied.state.iteration, 1);
  assert.ok(denied.state.plan.observer);
  assert.equal(denied.state.plan.observer.extendedSearch, false);
  assert.deepEqual(denied.state.plan.delivery.reviewers, []);
  const solo = await run({strategy: 'single'});
  assert.ok(solo.state.qualityHistory);
  assert.ok(solo.state.qualityHistory.every(entry => entry.accepted));
  assert.ok(
    solo.events
      .filter(e => e.iteration > 1 && e.type === 'start')
      .every(e => ['T4', 'T5'].includes(expectValue(e.task)))
  );
  assert.equal(solo.state.plan.formation.instances.filter(i => i.addressable).length, 1);
});

test('計算の追加査読に失敗しても費用を精算し、採用済みの回答と予測を維持します', async t => {
  const {r, run, provider} = await setup(t);
  const complete = provider.complete.bind(provider);
  let count = 0;
  provider.complete = async req => {
    const response = await complete(req);
    if (req.task === 'Q1' && ++count === 2) return {...response, text: '{"unknown":true}'};
    return response;
  };
  const {state: s, events, files} = await run();
  assert.equal(count, 2);
  assert.equal(s.iteration, 1);
  assert.ok(s.qualityHistory);
  assert.equal(s.qualityHistory.length, 1);
  assert.equal(s.qualityHistory[0].accepted, false);
  assert.ok(s.qualityHistory[0].cost > 0);
  assert.ok(events.some(e => e.discardAfter));
  assert.equal(s.plan.improvements, undefined);
  const snapshot = exportSnapshot(r.db, s.id);
  assert.ok(snapshot);
  assert.equal(snapshot.files['answer.json'], files['answer.json']);
  assert.match(markdown(snapshot.report, snapshot.files), /合格済みの版を維持/);
  assert.doesNotMatch(files['answer.md'], /分割ごとの安定性/);
});

test('追加査読の使用量が不明なら再送せず、失敗と予約を維持して直前の合格版だけを表示します', async t => {
  const {r, provider, chats} = await setup(t);
  const complete = provider.complete.bind(provider);
  let count = 0;
  provider.complete = async req => {
    if (req.task === 'Q1' && ++count === 2) throw Object.assign(Error('service unavailable'), {status: 503});
    return complete(req);
  };
  const s = await r.wait(r.start({mission, attachments, budget: cap, dynamicTools: false}));
  assert.equal(s.status, 'failed');
  assert.equal(count, 2);
  assert.ok(s.reserved > 0 && s.cost + s.reserved <= cap);
  const {events} = r.read(s.id);
  const initial = events.find(e => e.type === 'finish' && e.task === 'T5');
  const before = exportSnapshot(r.db, s.id, s.seq - 1);
  assert.ok(before);
  assert.equal(before.report.retained, undefined);
  assert.deepEqual(before.files, {});
  const {report, files} = expectValue(exportSnapshot(r.db, s.id));
  assert.equal(report.status, 'failed');
  assert.equal(report.observer.reserved, s.reserved);
  assert.ok(initial && report.retained);
  assert.equal(report.retained.source, initial.seq);
  assert.equal(report.retained.iteration, initial.iteration);
  assert.equal(files['answer.json'], r.textFiles(s.id, s.rev, initial.iteration)['answer.json']);
  const md = markdown(report, files);
  assert.match(md, /未精算/);
  assert.match(md, /合格版.*反復 1/);
  assert.match(md, /HTTP 503/);
  assert.doesNotMatch(md, /作業中の成果は未確定です/);
  assert.doesNotMatch(md, /分割ごとの安定性|完了報告/);
  const calls = chats.length;
  const answer = await answerWithLanguage(r, s.id, {at: s.seq, question: '最終評価の正解率は？'});
  assert.equal(answer.method, 'record');
  assert.match(answer.answer, /合格版/);
  assert.ok(answer.sources.includes(initial.seq));
  const funds = await answerWithLanguage(r, s.id, {at: s.seq, question: 'なぜ予算を余らせましたか？'});
  assert.match(funds.answer, /HTTP 503/);
  assert.match(funds.answer, /未精算/);
  assert.ok(funds.sources.includes(initial.seq));
  assert.equal(chats.length, calls);
  assert.deepEqual(r.read(s.id).events, events);
  r.db.exec('SAVEPOINT incomplete');
  r.db.prepare("DELETE FROM artifacts WHERE run=? AND name='submission.csv'").run(s.id);
  assert.equal(expectValue(exportSnapshot(r.db, s.id)).report.retained, undefined);
  r.db.exec('ROLLBACK TO incomplete; RELEASE incomplete');
  assert.ok(expectValue(exportSnapshot(r.db, s.id)).report.retained);
  r.db.prepare("DELETE FROM artifacts WHERE run=? AND name='tests.json'").run(s.id);
  assert.equal(expectValue(exportSnapshot(r.db, s.id)).report.retained, undefined);
  assert.deepEqual(expectValue(exportSnapshot(r.db, s.id)).files, {});
});

test('文章の計測にも同じ改善方針を適用し、資料を送らず、設定による無効化にも対応します', async t => {
  const {run, chats, decisions} = await setup(t);
  const assisted = await run(text);
  assert.deepEqual(assisted.state.plan.improvements, ['spacing', 'concentration']);
  assert.match(assisted.files['answer.md'], /空白と改行の影響/);
  assert.match(assisted.files['answer.md'], /66\.67%/);
  assert.doesNotMatch(JSON.stringify({chats, decisions}), /nonpublic/);
  const policy = taxonomy.roles.Observer.budget;
  try {
    taxonomy.roles.Observer.budget = {...policy, improvementPasses: 0};
    const disabled = await run(text);
    assert.equal(disabled.state.iteration, 1);
    assert.equal(disabled.state.qualityHistory, undefined);
  } finally {
    taxonomy.roles.Observer.budget = policy;
  }
});

async function pauseAtReview(r: Runtime, provider: Provider, config: MissionInput) {
  const complete = provider.complete;
  let count = 0;
  provider.complete = async req => {
    if (req.task === 'Q1' && ++count === 2) r.control(id, 'pause');
    assert.ok(complete);
    return complete(req);
  };
  const id = r.start({...config, budget: cap, dynamicTools: false});
  const paused = await r.wait(id);
  provider.complete = complete;
  assert.equal(paused.status, 'paused');
  assert.equal(paused.reserved, 0);
  assert.ok(paused.done.includes('Q1') && !paused.done.includes('T4'));
  return id;
}

test('追加査読の途中で再起動し、別の担当に指示しても完了済みの査読は再送せずに統合と検算を行います', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'friday-compute-'));
  const {provider, chats, decisions, searches} = await reviewProvider();
  let first: Runtime | null = new Runtime({dir, provider}),
    second: Runtime | undefined;
  t.after(() => {
    first?.close();
    second?.close();
    rmSync(dir, {recursive: true, force: true});
  });
  const id = await pauseAtReview(first, provider, text);
  first.close();
  first = null;
  second = new Runtime({dir, provider});
  second.control(id, 'steer', '内容が偏っていないか、確認してください。', 'role:UserReviewer');
  second.control(id, 'resume');
  const s = await second.wait(id);
  const {events} = second.read(id);
  assert.equal(s.status, 'completed');
  assert.equal(s.rev, 2);
  assert.equal(chats.filter(c => c.task === 'T1').length, 1);
  assert.equal(chats.filter(c => c.task === 'Q1').length, 2);
  assert.ok(events.some(e => e.task === 'Q1' && e.reusedFrom === 1));
  assert.deepEqual(expectValue(events.find(e => e.type === 'replan')?.definition).improvements, ['spacing']);
  assert.match(chats.filter(c => c.task === 'T4')[1].prompt, /空白と改行の影響/);
  assert.match(chats.filter(c => c.task === 'U1')[1].prompt, /内容が偏って/);
  assert.doesNotMatch(chats.filter(c => c.task === 'U1')[1].prompt, /空白と改行の影響/);
  assert.deepEqual(
    s.reports.filter(c => c.insight && c.ok).map(c => c.insight),
    ['spacing', 'concentration']
  );
  assert.equal(s.plan.config.budget, cap);
  assert.equal(
    s.cost,
    events.filter(e => e.type === 'usage').reduce((n, e) => n + expectValue(e.cost), 0)
  );
  assert.ok(events.every(e => e.total + e.reserved <= cap));
  assert.equal(s.reserved, 0);
  assert.equal(searches.length, 0);
  assert.doesNotMatch(JSON.stringify({chats, decisions}), /nonpublic/);
  assert.deepEqual(expectValue(fleetCheck(second.db, id)).issues, []);
});

test('追加査読後に評価指標を変更した場合は、古い集計と所見を引き継ぎません', async t => {
  const {r, provider, chats} = await setup(t);
  const id = await pauseAtReview(r, provider, {mission, attachments});
  r.control(id, 'steer', 'F1を優先してください。', 'trainer');
  r.control(id, 'resume');
  const s = await r.wait(id);
  const {events} = r.read(id);
  assert.equal(s.status, 'completed');
  assert.equal(s.plan.delivery.metric, 'f1');
  assert.equal(expectValue(events.find(e => e.type === 'replan')?.definition).improvements, undefined);
  assert.ok(!events.some(e => e.reusedFrom));
  assert.equal(JSON.parse(r.textFiles(id, 2, s.iteration)['metrics.json']).metric, 'f1');
  const updated = chats.filter(c => c.task === 'Q1')[2];
  assert.match(updated.prompt, /基準は f1/);
  assert.doesNotMatch(updated.prompt, /additionalChecks/);
  assert.ok(s.reports.every(c => c.ok));
});

test('追加査読の担当自身に指示した場合は新しい指示と集計を一緒に渡します', async t => {
  const {r, provider, chats} = await setup(t);
  const id = await pauseAtReview(r, provider, text);
  r.control(id, 'steer', '数え方の違いを確認してください。', 'role:Reviewer');
  r.control(id, 'resume');
  const s = await r.wait(id);
  const reviews = chats.filter(c => c.task === 'Q1');
  assert.equal(s.status, 'completed');
  assert.equal(reviews.length, 3);
  assert.match(expectValue(reviews.at(-1)).prompt, /数え方の違い/);
  assert.match(expectValue(reviews.at(-1)).prompt, /空白と改行の影響/);
  assert.ok(!r.read(id).events.some(e => e.task === 'Q1' && e.reusedFrom));
  assert.deepEqual(s.plan.improvements, ['spacing', 'concentration']);
});

test('監査モデルの提案で利用者の誤判定分析を先に実施し、根拠のある追加査読だけを行います', async t => {
  const {provider, chats} = await fakeProvider(undefined, {
    T1: {technical: '偏りを確認します。', user: '誤判定に注意します。'},
    T4: {note: '追加の検証を推奨します。'},
    OBSERVER: {priority: 'mistakes', note: '見逃しと誤検出の違いを先に確認します。'}
  });
  const runtime = new Runtime({dir: ':memory:', provider});
  t.after(() => runtime.close());
  const s = await runtime.wait(
    runtime.start({mission, attachments, budget: cap, iterations: 3, languageRoles: true, dynamicTools: false})
  );
  assert.equal(s.status, 'completed');
  assert.ok(s.officerNotes && s.qualityHistory && s.plan.officers);
  assert.equal(s.officerNotes.Observer.priority, 'mistakes');
  assert.deepEqual(
    s.qualityHistory.map(h => h.proposal.actions),
    [['mistakes'], ['stability', 'missing']]
  );
  assert.equal(chats.filter(c => c.task === 'OBSERVER').length, 1);
  assert.doesNotMatch(JSON.stringify(chats.filter(c => ['OBSERVER', 'REPORTER'].includes(c.task))), /private-area/);
  const events = runtime.read(s.id).events;
  const opinion = events.find(e => e.type === 'role_opinion' && e.role === 'Observer');
  const first = events.find(e => e.type === 'retry' && e.phase === 'enhancement');
  assert.ok(opinion && first?.budgetAudit);
  assert.ok(opinion.seq < first.seq);
  assert.deepEqual(first.affected, ['U1', 'T4', 'T5']);
  assert.equal(first.budgetAudit.buffer, expectValue(s.plan.officers.find(o => o.role === 'Reporter')).ceiling);
  assert.ok(events.every(e => e.total + e.reserved <= cap));
  assert.deepEqual(expectValue(fleetCheck(runtime.db, s.id)).issues, []);
});
