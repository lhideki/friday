import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {TestContext} from 'node:test';
import test from 'node:test';
import type {Files, RunEvent, RuntimeOptions} from '../../src/contracts/index.ts';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {exportSnapshot} from '../../src/reporting/report-files.ts';
import {askReport} from '../../src/reporting/report-questions.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {ratingRows, replayMetrics} from '../../src/shared/metrics.ts';
import {degree, readingRating, touchRating} from '../../src/tools/verification/experience.ts';
import {project} from '../../web/fleet/observatory.ts';
import {counter} from '../fixtures/artifact-fixture.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const policy = {trials: 3, threshold: 75};
const touch = (minSide: number, fits = true) => touchRating(policy, [{width: 320, minSide, fits}]);
const inspect = (minSide = 34) =>
  Array.from({length: 5}, (_, i) => ({name: '操作 ' + i, ok: true, ...(i === 4 ? {fuzzy: touch(minSide)} : {})}));
const runner = async () => [{name: '画面', target: 'T2', ok: true}];
const options = {budget: 3000000, fault: false, iterations: 3};
const setup = async (t: TestContext, overrides: RuntimeOptions = {}) => {
  const provider = overrides.provider ?? (await fakeProvider()).provider;
  const r = new Runtime({
    dir: ':memory:',
    provider,
    runner,
    inspectUser: async (files: Files) => inspect(files['artifact.txt'].includes('min-height:48px') ? 48 : 34),
    ...overrides
  });
  t.after(() => r.close());
  return r;
};

test('境界で重なるファジー集合を使い、入力条件に応じた段階評価を再現します', () => {
  assert.deepEqual(degree(0.35).membership, {difficult: 30, mixed: 70, easy: 0});
  for (let i = -10; i < 111; i++) {
    const {score, membership} = degree(i / 100);
    assert.ok(score >= 0 && score <= 100);
    assert.equal(
      Object.values(membership).reduce((a, b) => a + b),
      100
    );
  }
  assert.equal(touch(43).score, 75);
  assert.equal(touch(43).suggested, false);
  assert.equal(touch(42).action, 'touch');
  assert.equal(touch(48, false).score, 0);
  assert.equal(
    touchRating(policy, [
      {width: 320, minSide: 48, fits: true},
      {width: 412, minSide: 48, fits: false}
    ]).score,
    50
  );
  const text = '長い文'.repeat(40);
  const reading = readingRating(policy, [{body: text}]);
  assert.equal(reading.trials.length, 3);
  assert.ok(reading.score < readingRating(policy, [{body: '短い文です。'}]).score);
  assert.ok(!JSON.stringify(reading).includes('長い文'));
});

test('上限内の追加改善は全依存先を含む独立監査を経て採用し、必要のない工程を再発注しません', async t => {
  const r = await setup(t);
  const s = await r.wait(r.start(options));
  assert.equal(s.status, 'completed');
  assert.equal(s.iteration, 2);
  assert.ok(s.qualityHistory && s.report?.metrics.roles && s.report?.metrics.costs);
  assert.equal(s.qualityHistory.length, 1);
  assert.ok(s.qualityHistory[0].accepted);
  assert.equal(s.report.repairs.length, 0);
  assert.deepEqual(s.plan.improvements, ['touch']);
  const {events} = r.read(s.id);
  const quote = events.find(e => e.phase === 'enhancement' && e.estimate);
  const pass = events.find(e => e.phase === 'enhancement' && e.type === 'retry');
  assert.ok(quote?.estimate && pass?.budgetAudit);
  assert.ok(quote.seq < pass.seq);
  assert.equal(quote.role, 'Manager');
  assert.equal(pass.budgetAudit.role, 'Observer');
  assert.equal(quote.estimate.ceiling, pass.budgetAudit.required);
  assert.ok(pass.budgetAudit.forecast >= s.cost);
  const tasks = events.filter(e => e.iteration === 2 && e.type === 'start').map(e => e.task);
  assert.deepEqual(
    tasks,
    quote.estimate.work.map(w => w.task)
  );
  for (const id of ['T2', 'U1', 'U2', 'U3', 'Q1', 'T4', 'T5']) assert.ok(tasks.includes(id));
  assert.ok(!tasks.includes('T3') && !tasks.includes('T1'));
  assert.deepEqual(s.report.metrics, replayMetrics(events));
  assert.equal(
    s.report.metrics.roles.reduce((sum, row) => sum + row.cost, 0),
    s.cost
  );
  assert.equal(expectValue(s.report.metrics.costs.at(-1))[1], s.cost);
  assert.ok(events.every(e => e.total + e.reserved <= options.budget));
  assert.equal(s.reserved, 0);
  assert.deepEqual(s.report.doubts, []);
  assert.equal(s.refinement, undefined);
  assert.deepEqual(
    ratingRows(s.report).map(r => [r.before, r.score]),
    [[30, 100]]
  );
  const first = events.find(e => e.type === 'observation');
  assert.ok(first?.advice && first?.report?.brief?.ratings && first?.report?.metrics.tests);
  assert.equal(first.advice.decision, 'enhance');
  assert.equal(first.report.brief.ratings[0].score, 30);
  assert.equal(first.report.metrics.tests.length, 1);
  assert.equal(first.report.observer.improvements.length, 0);
  assert.equal(project(s.plan, events.slice(0, first.seq)).plan.improvements, undefined);
});

test('改善しない版や機能が退行した版は不採用にし、精算・履歴と確定した成果物を分離します', async t => {
  for (const regression of [true, false]) {
    let n = 0;
    const r = await setup(t, {
      runner: async (_files, _features, _signal, capture) => {
        assert.ok(capture);
        capture(Buffer.from('screen-' + ++n));
        return [{name: '描画', target: 'T2', ok: n === 1 || !regression}];
      },
      ...(!regression ? {inspectUser: async () => inspect()} : {})
    });
    const s = await r.wait(r.start(options));
    const {events} = r.read(s.id);
    const rejected = events.find(e => e.discardAfter);
    assert.equal(s.status, 'completed');
    assert.equal(s.iteration, 1);
    assert.ok(s.report?.metrics.tests && s.report?.metrics.costs && s.report?.brief?.ratings);
    assert.equal(s.report.observer.improvements.length, 1);
    assert.ok(rejected?.quality);
    assert.equal(rejected.quality.accepted, false);
    assert.ok(rejected.quality.cost > 0);
    assert.equal(
      s.cost,
      events.filter(e => e.type === 'usage').reduce((n, e) => n + expectValue(e.cost), 0)
    );
    assert.equal(s.reserved, 0);
    assert.equal(s.report.metrics.tests[1].reverted, true);
    assert.equal(s.report.metrics.tests[1].passed, regression ? 5 : 6);
    assert.equal(expectValue(s.report.metrics.costs.at(-1))[1], s.cost);
    assert.equal(s.report.brief.ratings[0].score, 30);
    assert.equal(s.report.observer.fixed.passed, 1);
    assert.deepEqual(s.report.doubts, []);
    assert.doesNotMatch(r.textFiles(s.id, 1, s.iteration)['artifact.txt'], /min-height:48px/);
    assert.match(r.textFiles(s.id, 1, 2)['artifact.txt'], /min-height:48px/);
    const snapshot = expectValue(exportSnapshot(r.db, s.id));
    assert.equal(Buffer.from(snapshot.files['preview.png']).toString(), 'screen-1');
    const file = expectValue(
      snapshot.activity?.rows.find(row => row.summary.includes('作成した') && row.summary.includes('ファイル'))
    );
    assert.match(file.summary, /最終版に採用.*追加改善.*不採用/);
    assert.equal(file.summary.match(/最終版に採用/g)?.length, 1);
    const frame = project(s.plan, events);
    assert.equal(frame.completed, s.plan.tasks.length);
    assert.ok(frame.nodes.output.artifacts.every(f => f.source.iteration === 1));
    assert.equal(frame.reports[0].ok, true);
    assert.equal(project(s.plan, events.slice(0, rejected.seq - 1)).reports[0].ok, !regression);
  }
});

test('反復上限、無効化、修正予算の不足では改善を強行しません', async t => {
  const r = await setup(t);
  const original = taxonomy.roles.Observer.budget;
  let off;
  try {
    taxonomy.roles.Observer.budget = {...original, improvementPasses: 0};
    off = r.start(options);
  } finally {
    taxonomy.roles.Observer.budget = original;
  }
  const disabled = await r.wait(off);
  assert.equal(disabled.iteration, 1);
  assert.ok(disabled.briefing);
  assert.equal(disabled.briefing.budgetPolicy.improvementPasses, 0);
  const one = await r.wait(r.start({...options, iterations: 1}));
  assert.equal(one.iteration, 1);
  assert.ok(one.qualityStop != null);
  assert.match(one.qualityStop, /反復上限/);
  for (const s of [disabled, one]) {
    assert.equal(s.status, 'completed');
    assert.equal(s.qualityHistory, undefined);
    assert.equal(expectValue(s.userChecks.find(c => c.fuzzy)?.fuzzy).score, 30);
  }
  const tight = await r.wait(r.start({budget: 135000, fault: false, iterations: 4}));
  assert.equal(tight.status, 'completed');
  assert.ok(tight.qualityStop != null);
  assert.match(tight.qualityStop, /残予算/);
  const {events} = r.read(tight.id);
  const stop = events.find(e => e.type === 'quality_skipped');
  assert.ok(stop?.budgetAudit);
  assert.ok(stop.budgetAudit.shortfall > 0);
  assert.ok(!events.some(e => e.seq > stop.seq && e.type === 'start'));
  assert.equal(tight.reserved, 0);
});

test('追加作業で許可していない画面の置換は適用せず、呼び出し分を精算して元の画面を維持します', async t => {
  const {provider, chats} = await fakeProvider(undefined, {
    adjustment: {css: 'button{min-height:48px}', view: "return 'redesign'"}
  });
  const r = await setup(t, {provider});
  const s = await r.wait(r.start(options));
  assert.equal(s.status, 'completed');
  assert.equal(s.iteration, 1);
  assert.ok(s.qualityHistory && s.report?.brief && s.report?.metrics.tests);
  assert.equal(s.qualityHistory.length, 1);
  const [entry] = s.qualityHistory;
  assert.ok(!entry.accepted && entry.cost > 0);
  const changes = chats.filter(c => c.task === 'T2');
  assert.equal(changes.length, 2);
  assert.deepEqual(changes[1].schema.required, ['edits']);
  assert.equal(changes[1].schema.additionalProperties, false);
  const {events} = r.read(s.id);
  assert.ok(events.some(e => e.type === 'invalid' && e.task === 'T2'));
  assert.equal(
    s.cost,
    events.filter(e => e.type === 'usage').reduce((sum, e) => sum + expectValue(e.cost), 0)
  );
  assert.equal(s.reserved, 0);
  assert.equal(s.report.brief.comparison, undefined);
  assert.equal(s.report.metrics.tests.length, 1);
  assert.ok(!Object.hasOwn(s.plan, 'uiPresets') && !s.artifactFacts && !s.refinement);
  assert.match(r.textFiles(s.id, 1, 1)['artifact.txt'], /来場者数/);
});

test('画面の追加改善が未精算で止まっても、合格版とその検査だけを案内します', async t => {
  const {provider} = await fakeProvider();
  const complete = provider.complete.bind(provider);
  let attempts = 0;
  provider.complete = async req => {
    if (req.task === 'T2' && req.adjustments) {
      attempts++;
      throw Object.assign(Error('service unavailable'), {status: 503});
    }
    return complete(req);
  };
  const r = await setup(t, {provider});
  const s = await r.wait(r.start(options));
  assert.equal(s.status, 'failed');
  assert.equal(attempts, 1);
  assert.ok(s.reserved > 0 && s.cost + s.reserved <= options.budget);
  const {report, activity} = expectValue(exportSnapshot(r.db, s.id));
  const file = expectValue(
    activity?.rows.find(row => row.summary.includes('作成した') && row.summary.includes('ファイル'))
  );
  assert.match(file.summary, /直前の合格版.*未精算/);
  assert.doesNotMatch(JSON.stringify(activity), /最終版に採用/);
  assert.ok(report.retained);
  assert.equal(report.retained.format, 'file');
  assert.equal(report.retained.iteration, 1);
  assert.match(report.retained.text, /HTTP 503/);
  const files = r.textFiles(s.id, s.rev, report.retained.iteration);
  assert.match(files['artifact.txt'], /来場者数/);
  assert.ok(files['README.md']);
  assert.deepEqual(JSON.parse(files['tests.json']), await runner());
  assert.equal(expectValue(r.read(s.id).state.report).retained, undefined);
  r.db.prepare("DELETE FROM artifacts WHERE run=? AND name='criteria.json'").run(s.id);
  assert.equal(expectValue(exportSnapshot(r.db, s.id)).report.retained, undefined);
});

test('追加評価の一時停止・再起動でも最初の見出しと配色を維持し、改善作業を重複送信しません', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'friday-ui-'));
  const {provider, chats} = await fakeProvider(undefined, {
    T2: {content: counter.T2.content.replace('来場者数', '予定表').replace('</style>', 'main{color:#6e3577}</style>')}
  });
  const complete = provider.complete;
  const inspectUser = async (files: Files) => inspect(files['artifact.txt'].includes('min-height:48px') ? 48 : 34);
  let first: Runtime | null = new Runtime({dir, runner, inspectUser, provider}),
    second: Runtime | undefined;
  t.after(() => {
    first?.close();
    second?.close();
    rmSync(dir, {recursive: true, force: true});
  });
  provider.complete = async call => {
    if (call.adjustments) expectValue(first).control(id, 'pause');
    return complete(call);
  };
  const id = first.start(options);
  const paused = await first.wait(id);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.reserved, 0);
  assert.equal(first.read(id).state.artifactFacts, undefined);
  first.close();
  first = null;
  provider.complete = complete;
  second = new Runtime({dir, runner, inspectUser, provider});
  second.control(id, 'resume');
  const s = await second.wait(id);
  assert.equal(s.status, 'completed');
  assert.ok(s.qualityHistory);
  assert.equal(s.qualityHistory.length, 1);
  assert.ok(s.qualityHistory[0].accepted);
  assert.equal(chats.filter(c => c.task === 'T2').length, 2);
  const original = second.textFiles(id, 1, 1);
  const current = second.textFiles(id, 1, s.iteration);
  assert.match(current['artifact.txt'], /予定表/);
  assert.notEqual(current['artifact.txt'], original['artifact.txt']);
  assert.equal(
    current['artifact.txt'].replace(/main\{color:#6e3577\}.*?<\/style>/, 'main{color:#6e3577}</style>'),
    original['artifact.txt']
  );
  assert.match(current['artifact.txt'], /#6e3577/);
  assert.ok(s.plan.tasks.every(t => !t.adjustments && !t.refinement));
  assert.ok(!s.artifactFacts);
});

test('自動予算で実装ごとの操作試験と同じ画面幅の評価を繰り返し、改善を確認します', async t => {
  const {provider, chats, searches} = await fakeProvider();
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const s = await r.wait(r.start({mission: '来場者数を数えるアプリを作成してください。'}));
  const {events} = r.read(s.id);
  assert.equal(s.status, 'completed');
  assert.equal(s.iteration, 2);
  assert.equal(s.plan.config.budgetMode, 'auto');
  assert.equal(s.userChecks.length, 5);
  assert.ok(s.userChecks.every(c => c.ok));
  assert.equal(searches.length, 0);
  assert.deepEqual(
    events.filter(e => e.review?.request.role === 'UserReviewer').map(e => e.type),
    ['role_joined']
  );
  const reviews = events.filter(e => e.support?.simulatedUser);
  const ratings = (e: RunEvent) => expectValue(e.support?.checks).flatMap(c => (c.fuzzy ? [c.fuzzy] : []));
  const [before, after] = reviews.map(ratings);
  assert.equal(reviews.length, 2);
  assert.deepEqual(
    before.map(f => f.action),
    ['touch']
  );
  assert.deepEqual(
    before[0].trials.map(t => t.width),
    [320, 360, 412]
  );
  assert.ok(before[0].trials.every(t => t.minSide === 34 && t.fits));
  assert.ok(after[0].trials.every(t => expectValue(t.minSide) >= 48 && t.fits));
  assert.ok(after.every((f, i) => f.score > before[i].score && !f.suggested));
  const u = chats.filter(c => c.task === 'U1');
  assert.match(u[0].prompt, /最小辺は 34px/);
  assert.match(u[1].prompt, /最小辺は 48px/);
  for (const c of u) assert.doesNotMatch(c.prompt, /絵文字|全角空白|membership|trials/);
  assert.ok(events.every(e => e.total + e.reserved <= s.plan.config.budget && e.reserved >= 0));
  assert.ok(s.qualityHistory);
  assert.ok(s.qualityHistory.every(h => h.accepted && h.ceiling >= h.cost));
  assert.equal(
    s.cost - s.qualityHistory.reduce((sum, h) => sum + h.cost, 0),
    expectValue(events.find(e => e.type === 'observation')).total
  );
  const {files} = expectValue(exportSnapshot(r.db, s.id));
  for (const key of ['preview.png', 'mobile.png']) assert.ok(files[key]?.length > 500);
  for (const e of events.filter(e => e.report && e.report.status !== 'completed')) {
    assert.ok(e.report?.brief);
    assert.equal(e.report.brief.preview, false);
    assert.equal(e.report.brief.mobile, false);
  }
  const count = chats.length;
  const ask = (question: string, target?: string) => askReport(r.db, s.id, {at: s.seq, question, target});
  const score = ask('ファジー評価の点数を教えてください。');
  assert.deepEqual(score.consulted, []);
  assert.match(score.answer, /30 点から 100 点/);
  const initial = ask('初回の押しやすさは何点でしたか？');
  assert.deepEqual(initial.consulted, ['Observer']);
  assert.match(initial.answer, /34px/);
  assert.doesNotMatch(initial.answer, /48px/);
  const agent = ask('使いやすさの評価は？', 'agent:user-reviewer-1');
  assert.match(agent.answer, /反復 1.*30 点/);
  assert.match(agent.answer, /反復 2.*100 点/);
  const roles = ask('役割別の費用は？');
  assert.deepEqual(roles.consulted, []);
  assert.match(roles.answer, /UserReviewer \/ 利用者視点の評価担当/);
  const trend = ask('検査のグラフを説明してください。');
  assert.deepEqual(trend.consulted, []);
  assert.match(trend.answer, /反復 1[\s\S]*反復 2/);
  assert.match(ask('予算の何%を使いましたか？').answer, /%/);
  assert.equal(chats.length, count);
  assert.equal(r.state(s.id).seq, s.seq);
});

test('同じ画面の別々の改善を一度で検証でき、合計が上限と等しい場合も進めます', async t => {
  const inspectUser = async (files: Files) => {
    const checks = inspect(files['artifact.txt'].includes('min-height:48px') ? 48 : 34);
    const outline = files['artifact.txt'].includes('outline:3px');
    checks[0].fuzzy = {
      ...degree(outline ? 1 : 0.35),
      aspect: '選択位置',
      suggested: !outline,
      threshold: 75,
      action: 'focusRing',
      evidence: '輪郭の太さを確認しました。',
      trials: []
    };
    return checks;
  };
  const {provider} = await fakeProvider();
  const complete = provider.complete.bind(provider);
  // The reservation uses the higher write rate when the model has one.
  provider.complete = async req => ({
    ...(await complete(req)),
    input: expectValue(req.upperInput),
    write: req.upperInput,
    cached: 0,
    output: expectValue(req.limit)
  });
  const r = await setup(t, {provider, inspectUser});
  const config = {
    mission: '来場人数のカウンターアプリを作成し、利用者の観点で評価してください。',
    budget: 1000000,
    iterations: 2,
    fault: false,
    strategy: 'single',
    decisions: false
  };
  const s = await r.wait(r.start(config));
  assert.equal(s.status, 'completed');
  assert.equal(s.iteration, 2);
  assert.deepEqual(s.plan.improvements, ['touch', 'focusRing']);
  assert.ok(s.qualityHistory);
  assert.equal(s.qualityHistory.length, 1);
  const exact = await r.wait(r.start({...config, budget: s.cost}));
  assert.equal(exact.cost, s.cost);
  assert.ok(exact.report);
  assert.equal(exact.report.observer.remaining, 0);
  assert.deepEqual(exact.plan.improvements, s.plan.improvements);
  const tight = await r.wait(r.start({...config, budget: s.cost - 1}));
  assert.equal(tight.status, 'completed');
  // With one microdollar less, only a smaller improvement fits.
  assert.equal(tight.iteration, 2);
  assert.deepEqual(tight.plan.improvements, ['touch']);
  assert.ok(tight.cost < s.cost);
  const small = await r.wait(r.start({...config, budget: tight.cost - 1}));
  assert.equal(small.iteration, 1);
  assert.equal(small.status, 'completed');
  assert.ok(small.cost < tight.cost);
  const audit = expectValue(r.read(small.id).events.find(e => e.type === 'quality_skipped')).budgetAudit;
  assert.ok(audit);
  assert.equal(audit.shortfall, s.cost - small.plan.config.budget);
});

test('紹介サイトでも試行条件を記録し、任意のページの目次リンクを再確認します', async t => {
  const {provider} = await fakeProvider(undefined, {
    T1: {
      title: '麦',
      summary: 'パン屋の紹介です。',
      languages: ['ja'],
      contract: '営業時間へのリンクは hoursLink です。',
      requirements: ['目次をクリックして営業時間を読めます'],
      extension: 'html'
    },
    T3: {
      criteria: [
        {
          requirement: '目次をクリックして営業時間を読めます',
          steps: [
            {op: 'click', id: 'hoursLink', value: ''},
            {op: 'contains', id: 'hours', value: '9時'}
          ]
        }
      ]
    },
    T2: {
      content:
        '<!doctype html><style>nav a{display:inline-flex;min-width:55px;min-height:34px}</style><nav><a id="hoursLink" href="#hours">営業時間</a></nav><h2 id="hours">9時から</h2>'
    }
  });
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const original = taxonomy.roles.UserReviewer.fuzzy;
  let id;
  try {
    taxonomy.roles.UserReviewer.fuzzy = {trials: 4, threshold: 75};
    id = r.start({...options, mission: 'パン屋のサイトを作成してください。'});
  } finally {
    taxonomy.roles.UserReviewer.fuzzy = original;
  }
  const s = await r.wait(id);
  assert.equal(s.status, 'completed');
  assert.equal(s.plan.delivery.kind, 'artifact');
  assert.ok(s.reports.some(c => c.name.includes('営業時間')));
  assert.ok(s.briefing && s.report?.brief);
  assert.deepEqual(s.briefing.fuzzy, {trials: 4, threshold: 75});
  const rows = ratingRows(s.report);
  assert.equal(expectValue(rows.find(r => r.aspect === '押しやすさ')).trials.length, 4);
  assert.ok(s.reports.every(check => check.ok));
  assert.ok(s.reports.some(check => check.name.includes('目次')));
  assert.ok(s.report.brief.mobile);
  assert.equal(s.searchUsed, 0);
});
