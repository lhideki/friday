import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempDisposableSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import type {TestContext} from 'node:test';
import test from 'node:test';
import {estimateWithLanguage} from '../../src/agents/strategy-advice.ts';
import type {Fact, MissionInput, Question, RuntimeOptions} from '../../src/contracts/index.ts';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {openAIModels} from '../../src/models/catalog.ts';
import {officerQuotes} from '../../src/agents/officers.ts';
import {savedOptions} from '../../src/planning/scope.ts';
import {plan as makePlan} from '../../src/planning/planner.ts';
import {sample} from '../../src/planning/scope.ts';
import {timeEstimate} from '../../src/shared/time.ts';
import {markdown} from '../../src/reporting/report-export.ts';
import {answerWithLanguage, questionView} from '../../src/reporting/report-questions.ts';
import {draftScope, ledger} from '../../src/runtime/consultations.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {initialEstimate, replayMetrics} from '../../src/shared/metrics.ts';
import {project} from '../../web/fleet/observatory.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {estimateReply as defaults} from '../fixtures/language-provider.ts';
import type {Assess, Replies} from '../fixtures/research-fixture.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const mission = sample + '追加の査読は不要です。';
async function setup(t: TestContext, overrides: Replies = {}, options: RuntimeOptions = {}, assess?: Assess) {
  const question: {known: boolean; answer: string; sources: number[]} = {
    known: true,
    answer: '画面の検査を確認しました。',
    sources: []
  };
  const fixture = await fakeProvider(undefined, {ESTIMATE: defaults, QUESTION: question, ...overrides}, assess);
  const runtime = new Runtime({
    dir: ':memory:',
    provider: fixture.provider,
    inspectUser: async () => [],
    runner: async () => [{name: '画面', ok: true, target: 'T2'}],
    ...options
  });
  t.after(() => runtime.close());
  const input: MissionInput = {
    live: true,
    mission,
    iterations: 2,
    languageRoles: true,
    draftId: crypto.randomUUID(),
    compare: true
  };
  return {
    ...fixture,
    runtime,
    question,
    input,
    db: runtime.db,
    estimate: (opts: MissionInput) => estimateWithLanguage(runtime, opts),
    ask: (id: string, opts: Question) => answerWithLanguage(runtime, id, opts)
  };
}

test('Planning、Manager、Verifier、Observer、Reporter は予算と利用権の範囲で上位モデルと high を使います', async t => {
  const {estimate, input, provider, runtime, chats, ask} = await setup(t);
  provider.catalog.models = [...openAIModels].reverse();
  const plan = await estimate(input);
  assert.equal(plan.config.planning?.model, 'gpt-6.3-astra');
  assert.equal(plan.config.planning?.effort, 'high');
  const launch = {...input, estimateId: plan.estimateId, budget: plan.config.budget, budgetMode: 'auto'};
  const s = await runtime.wait(runtime.start(launch));
  assert.equal(s.status, 'completed');
  await ask(s.id, {at: s.seq, question: 'どの検査に合格しましたか？', target: 'fleet'});
  for (const task of ['ESTIMATE', 'T1', 'T4', 'VERIFIER', 'OBSERVER', 'REPORTER', 'QUESTION']) {
    const req = expectValue(chats.find(c => c.task === task));
    assert.equal(req.model, 'gpt-6.3-astra', task);
    assert.equal(req.effort, 'high', task);
    if (task === 'VERIFIER') assert.equal(req.limit, 850);
    else assert.ok(req.limit >= 2000);
  }
  assert.equal(chats.find(c => c.task === 'T3')?.effort, 'none');
  assert.equal(s.plan.officers?.find(o => o.role === 'Router')?.calls[0].effort, null);
  assert.ok(s.cost <= s.plan.config.budget && s.reserved === 0);
  const next = {...input, draftId: crypto.randomUUID()};
  const reduced = runtime.preview({...next, budget: 600000});
  assert.ok(reduced.budgetEstimate && reduced.budgetEstimate.recommended <= 600000);
  assert.equal(reduced.tasks[0].model, 'gpt-6.2-sol');
  assert.equal(reduced.tasks[0].effort, 'high');
  const replay = makePlan(savedOptions(reduced.config, reduced.resolved), taxonomy.agents, provider.catalog);
  assert.deepEqual(replay.officers, reduced.officers);
  const pinned = runtime.preview({...next, model: 'gpt-6.2-sol'});
  assert.ok(pinned.tasks.filter(t => t.quality).every(t => t.model === 'gpt-6.2-sol'));
  assert.equal(pinned.tasks[0].effort, 'high');
  assert.equal(pinned.officers?.find(o => o.role === 'Reporter')?.calls.at(-1)?.model, 'gpt-6.2-sol');
  const limited = officerQuotes(mission, provider.catalog, 'gpt-6-luna', true);
  assert.equal(limited.find(o => o.role === 'Reporter')?.calls.at(-1)?.effort, 'medium');
  assert.ok(limited.every(o => o.calls.every(c => c.effort !== 'high')));
  provider.catalog.models = provider.catalog.models.filter(m => !m.id.includes('astra'));
  assert.equal(runtime.preview(next).tasks[0].model, 'gpt-6.2-sol');
});

test('以前に確認済みの監査・報告のモデル、推論量、出力上限を再編成しても変更しません', async t => {
  const {provider} = await setup(t);
  const old = officerQuotes(mission, provider.catalog, 'gpt-6.2-sol', true);
  assert.ok(old.length);
  for (const spec of old) {
    const gen = spec.calls.find(c => c.purpose === 'generation');
    if (!gen) continue;
    gen.model = 'gpt-5.4-mini';
    gen.effort = 'low';
    gen.limit = 850;
  }
  const refreshed = officerQuotes(mission, {...provider.catalog, models: openAIModels}, '', true, old);
  assert.equal(refreshed.length, old.length);
  for (const spec of refreshed) {
    const prior = expectValue(old.find(o => o.role === spec.role));
    const terms = (calls: typeof spec.calls) => calls.map(c => [c.api, c.model, c.effort, c.limit]);
    assert.deepEqual(terms(spec.calls), terms(prior.calls));
    assert.ok(spec.ceiling <= prior.ceiling);
  }
});

test('時間の見積もりには難易度別の余裕を設け、不正な値は採用しません', () => {
  const reason = '検査の時間を含めます。';
  for (const [level, minutes] of Object.entries({routine: 30, standard: 60, complex: 120, advanced: 240})) {
    assert.equal(timeEstimate(level, 2, reason)?.seconds, 60 * minutes);
  }
  assert.equal(timeEstimate('advanced', 720, reason)?.seconds, 86400);
  assert.equal(timeEstimate('unknown', 44, reason), undefined);
  for (const n of [0, -3, 1.5, 721, '25', null, Number.NaN]) {
    assert.equal(timeEstimate('complex', n, reason), undefined);
  }
});

test('推定した時間は開始時に引き継ぎ、手動の秒数を優先します', async t => {
  const reason = '並列の調査後に複数の案を検証します。';
  const {estimate, input, runtime, chats} = await setup(t, {
    ESTIMATE: {...defaults, difficulty: 'complex', workMinutes: 80, timeReason: reason}
  });
  const p = await estimate(input);
  assert.deepEqual(p.config.planning?.assessment?.time, {difficulty: 'complex', minutes: 80, seconds: 9900, reason});
  assert.equal(p.config.seconds, 9900);
  assert.ok(p.config.autoSeconds);
  const launch = {...input, estimateId: p.estimateId, budget: p.config.budget, budgetMode: 'auto'};
  assert.equal((await estimate(launch)).config.seconds, 9900);
  const s = await runtime.wait(runtime.start(launch));
  assert.equal(s.plan.config.seconds, 9900);
  assert.equal(chats.filter(c => c.task === 'ESTIMATE').length, 1);
  const fixed = await estimate({...input, draftId: crypto.randomUUID(), seconds: 85});
  assert.equal(fixed.config.planning?.assessment?.time?.seconds, 9900);
  assert.equal(fixed.config.seconds, 85);
  assert.equal(fixed.config.autoSeconds, false);
});

test('推定前は送信せず、Manager の推定と予備費を同じ下書きにだけ適用します', async t => {
  const {estimate, input, runtime, db, chats, decisions} = await setup(t);
  input.attachments = [{name: '非公開.md', data: Buffer.from('private-text-001').toString('base64')}];
  const local = await runtime.estimate(input);
  assert.equal(chats.length + decisions.length, 0);
  assert.equal(ledger(db, expectValue(draftScope(input.draftId))).count, 0);
  const p = await estimate(input);
  assert.equal(p.config.seconds, 3600);
  assert.ok(!Object.hasOwn(p, 'quote'));
  const prior = p.config.planning;
  assert.ok(prior);
  assert.equal(prior.effort, 'high');
  assert.deepEqual(
    prior.usage.map(c => c.api),
    ['decisions', 'chat']
  );
  assert.equal(p.resolved, 'matrix');
  const {difficulty, workMinutes, timeReason, ...expected} = defaults;
  assert.deepEqual(prior.assessment, {
    ...expected,
    time: {difficulty, minutes: workMinutes, reason: timeReason, seconds: 3600}
  });
  assert.equal(p.autoReason, defaults.reason);
  assert.equal(
    prior.spent,
    prior.usage.reduce((n, c) => n + c.cost, 0)
  );
  assert.ok(prior.spent > 0 && prior.spent <= prior.usage.reduce((n, c) => n + c.cap, 0));
  assert.ok(local.comparison);
  const matrix = local.comparison.rows.find(row => row.strategy === 'matrix');
  assert.ok(p.budgetEstimate && matrix?.initial != null && matrix?.retry != null && matrix?.expected != null);
  assert.equal(p.budgetEstimate.initial, matrix.initial + prior.spent);
  assert.equal(p.budgetEstimate.retry, Math.ceil(matrix.retry * 1.5));
  assert.equal(initialEstimate(p), matrix.expected + prior.spent);
  assert.doesNotMatch(JSON.stringify([chats, decisions]), /private-text|非公開/);
  assert.equal(chats[0].schema.properties.strategy.enum.length, Object.keys(taxonomy.structures).length);
  const launch = {...input, budget: p.config.budget, budgetMode: 'auto', estimateId: p.estimateId};
  assert.throws(() => runtime.preview({...launch, mission: '別の命題です。'}), /条件が変わり/);
  assert.throws(() => runtime.preview({...launch, allowJoins: false}), /条件が変わり/);
  assert.throws(() => runtime.preview({...launch, seconds: 90}), /条件が変わり/);
  assert.equal(runtime.preview({...launch, budget: 50000}).config.budget, 50000);
  assert.equal(runtime.preview({...launch, budget: 50000}).resolved, 'matrix');
  const s = await runtime.wait(runtime.start(launch));
  assert.equal(s.status, 'completed');
  assert.equal(s.plan.resolved, 'matrix');
  assert.equal(s.spending.planning, prior.spent);
  assert.equal(
    s.cost,
    Object.values(expectValue(s.byApi)).reduce((n, v) => n + v.cost, 0)
  );
  const {events} = runtime.read(s.id);
  assert.equal(events[0].total, prior.spent);
  assert.equal(
    events[0].inputTotal,
    prior.usage.reduce((n, v) => n + v.input, 0)
  );
  assert.equal(
    expectValue(replayMetrics(events).roles).reduce((n, c) => n + c.cost, 0),
    s.cost
  );
  assert.ok(events.every(e => e.total + e.reserved <= s.plan.config.budget));
  assert.throws(() => runtime.start(launch), /実行済み/);
  runtime.deleteRun(s.id);
  assert.equal(ledger(db, expectValue(draftScope(input.draftId))).count, 0);
});

test('推定ボタンの重複送信を防ぎ、予算だけを編集した場合は再推論しません', async t => {
  const {estimate, input, db, chats} = await setup(t);
  const once = {...input, requestId: crypto.randomUUID()};
  const a = await estimate(once);
  await assert.rejects(estimate(once), /重複/);
  assert.equal(chats.length, 1);
  const adjusted = await estimate({...input, budget: 500000, estimateId: a.estimateId});
  assert.equal(adjusted.config.budget, 500000);
  assert.equal(adjusted.resolved, 'matrix');
  assert.equal(chats.length, 1);
  const b = await estimate({...input, budget: 500000});
  assert.equal(b.config.budget, 500000);
  assert.ok(b.config.planning && a.config.planning);
  assert.equal(b.config.planning.spent, 2 * a.config.planning.spent);
  assert.equal(ledger(db, expectValue(draftScope(input.draftId))).count, 2);
  assert.equal(chats.length, 2);
});

test('明示した編成はモデルで変更できず、不正な提案でも精算した費用を保持します', async t => {
  const {estimate, input, runtime, chats} = await setup(t);
  input.strategy = 'hierarchical';
  const result = await estimate(input);
  assert.deepEqual(chats[0].schema.properties.strategy.enum, ['hierarchical']);
  assert.equal(result.resolved, 'hierarchical');
  assert.ok(result.config.planning?.fallback != null);
  assert.ok(result.config.planning.spent > 0);
  assert.match(result.config.planning.fallback, /検証/);
  assert.equal(result.config.planning.assessment, undefined);
  const insufficient = await estimate({...input, budget: 0});
  assert.ok(!Object.hasOwn(insufficient, 'quote'));
  assert.ok(insufficient.issues.some(text => text.includes('発生した推定費')));
  assert.throws(() => runtime.start({...input, budget: 0}), /推定費が設定した上限/);
  assert.equal(runtime.list().length, 0);
  assert.equal(chats.length, 1);
});

test('全額を精算できない推定は予約を残し、同じ下書きで再送しません', async t => {
  const {estimate, input, db, provider, decisions} = await setup(t);
  provider.complete = async () => {
    throw Error('response lost');
  };
  await assert.rejects(estimate(input), /使用量/);
  const prior = ledger(db, expectValue(draftScope(input.draftId)));
  assert.equal(prior.pending, 1);
  assert.ok(prior.spent > 0);
  await assert.rejects(estimate(input), /再送/);
  assert.equal(decisions.length, 1);
});

test('Router が配分し、検査後に Verifier と Observer が照合し、Reporter が総括します。費用と履歴にも反映します', async t => {
  const {runtime, chats, decisions} = await setup(t);
  const s = await runtime.wait(runtime.start({mission, iterations: 1, languageRoles: true}));
  assert.equal(s.status, 'completed');
  const {events} = runtime.read(s.id);
  const checked = events.find(e => e.type === 'finish' && e.task === 'T5');
  const opinions = events.filter(e => e.type === 'role_opinion');
  assert.deepEqual(
    opinions.map(e => e.role),
    ['Router', 'Verifier', 'Observer', 'Reporter']
  );
  assert.ok(checked);
  assert.ok(opinions[0].seq < checked.seq && checked.seq < opinions[1].seq);
  assert.equal(decisions[0].questions[0].name, 'routing');
  assert.match(expectValue(chats.at(-3)).prompt, /"tests":.*画面/);
  assert.match(expectValue(chats.at(-2)).prompt, /"verification":.*検査記録と要件/);
  assert.deepEqual(
    chats.map(c => c.task),
    ['T1', 'T2', 'T3', 'T4', 'VERIFIER', 'OBSERVER', 'REPORTER']
  );
  assert.match(expectValue(chats.at(-2)).prompt, /strategy.*checks/);
  assert.match(expectValue(chats.at(-1)).prompt, /"manager".*"observer".*使いやすさ/);
  assert.equal(decisions.length, chats.length + 1);
  assert.equal(s.reserved, 0);
  assert.ok(s.report?.metrics.roles);
  assert.equal(
    s.report.metrics.roles.reduce((n, r) => n + r.cost, 0),
    s.cost
  );
  const view = questionView(runtime.db, s.id, s.report.seq);
  const frame = project(s.plan, events);
  assert.ok(frame.nodes.router.calls[0].decision?.usage);
  for (const role of ['Router', 'Verifier']) {
    const asked = await answerWithLanguage(runtime, s.id, {question: '@' + role + ' 判断の結果は？', at: s.report.seq});
    assert.equal(asked.target, role);
  }
  assert.equal(frame.nodes.router.calls[0].generation, undefined);
  for (const role of ['Verifier', 'Observer', 'Reporter']) {
    const node = frame.nodes[role === 'Verifier' ? 'reviewer' : role.toLowerCase()];
    assert.ok(node.cost > 0);
    assert.ok(expectValue(node.calls[0].decision).usage && node.calls[0].usage);
    assert.ok(view.officers[role].some(e => e.text === expectValue(s.officerNotes)[role].note));
  }
  assert.match(markdown(s.report, runtime.files(s.id, 1, 1)), /監査と総括/);
});

test('Verifier の所見は不合格を覆せず、修正後の Reporter には前の検査の所見を渡しません', async t => {
  let checks = 0;
  const {runtime, chats} = await setup(
    t,
    {VERIFIER: {note: '初回でも合格と判断します。'}},
    {
      runner: async () => [{name: '再試験が必要です。', target: 'T2', ok: ++checks > 1}]
    }
  );
  const s = await runtime.wait(runtime.start({mission, budget: 1000000, iterations: 2, languageRoles: true}));
  assert.equal(s.status, 'completed');
  assert.equal(checks, 2);
  assert.equal(s.iteration, 2);
  assert.equal(s.officerNotes?.Verifier.iteration, 1);
  assert.match(expectValue(chats.find(c => c.task === 'OBSERVER')).prompt, /初回でも合格/);
  const final = expectValue(chats.find(c => c.task === 'REPORTER'));
  assert.doesNotMatch(final.prompt, /初回でも合格|"verification"|"advice"/);
  const contents = markdown(expectValue(s.report), runtime.files(s.id, s.rev, s.iteration));
  assert.match(contents, /Verifier.*反復 1.*初回でも合格/);
  assert.match(contents, /Reporter.*反復 2/);
});

test('精算不明の監査は停止し、検証不能の所見は検査の合否を書き換えません', async t => {
  const {runtime, provider, chats} = await setup(t, {OBSERVER: {note: '完了です。', priority: 'outside'}});
  const s = await runtime.wait(runtime.start({mission, iterations: 1, languageRoles: true}));
  assert.equal(s.status, 'completed');
  assert.ok(s.officerNotes);
  assert.ok(s.officerNotes.Observer.skipped);
  assert.equal(s.reserved, 0);
  const complete = provider.complete;
  provider.complete = async req => (req.task === 'OBSERVER' ? Promise.reject(Error('lost')) : complete(req));
  const blocked = await runtime.wait(runtime.start({mission, iterations: 1, languageRoles: true}));
  assert.equal(blocked.status, 'blocked');
  assert.ok(blocked.reserved > 0);
  assert.equal(chats.filter(c => c.task === 'REPORTER').length, 1);
});

test('送信直後のモデル回答、個体と再生時点の範囲、回答費の合算、履歴との一括削除を検査します', async t => {
  const {runtime, ask, db, chats, question, decisions} = await setup(t);
  const s = await runtime.wait(runtime.start({mission, iterations: 1, languageRoles: true}));
  assert.ok(s.report);
  const {id} = s,
    seq = s.report.seq;
  const original = runtime.read(id);
  const q = {question: '検査結果を教えてください。', at: seq, target: 'Reporter'};
  const before = chats.length;
  question.sources = [seq];
  assert.equal(questionView(db, id, seq).records.length, 0);
  const result = await ask(id, q);
  assert.ok(!Object.hasOwn(result, 'quote'));
  assert.equal(chats.length, before + 1);
  assert.equal(result.method, 'model');
  assert.equal(result.answer, question.answer);
  assert.ok(result.account && result.inference?.cost != null);
  assert.equal(result.inference.usage.length, 2);
  assert.equal(result.account.spent, result.inference.cost);
  assert.equal(expectValue(chats.at(-1)).task, 'QUESTION');
  assert.equal(chats.length + 1, decisions.length);
  assert.deepEqual(runtime.read(id), original);
  const member = questionView(db, id, seq).members.find(m => m.entries.some(e => e.task === 'T2'));
  assert.ok(member);
  const assignment = member.entries.find(e => e.task === 'T2' && e.type === 'assignment');
  assert.ok(assignment);
  const targeted = {...q, question: '何を担当しましたか？', at: assignment.seq, target: 'agent:' + member.id};
  question.sources = [seq]; // outside the replayed checkpoint
  const fallback = await ask(id, targeted);
  assert.ok(fallback.account && fallback.inference?.cost != null && fallback.reason != null);
  assert.equal(fallback.inference.role, member.role);
  assert.equal(fallback.account.spent, result.inference.cost + fallback.inference.cost);
  const context: {target: string; facts: Fact[]} = JSON.parse(
    expectValue(chats.at(-1)?.prompt.split('\n資料 ').at(-1))
  );
  assert.equal(context.target, targeted.target);
  assert.ok(context.facts.length);
  assert.ok(context.facts.every(f => f.event <= assignment.seq && member.entries.some(e => e.seq === f.event)));
  assert.doesNotMatch(expectValue(chats.at(-1)).prompt, /検査の結果と残る確認事項|使いやすさの改善/);
  assert.equal(fallback.method, 'record');
  assert.match(fallback.reason, /検証/);
  assert.ok(fallback.inference.cost > 0);
  assert.equal(questionView(db, id, assignment.seq).records.length, 1);
  assert.equal(questionView(db, id, seq).records.length, 2);
  assert.deepEqual(runtime.read(id), original);
  runtime.deleteRun(id);
  assert.equal(expectValue(db.prepare('SELECT count(*) n FROM questions').get()).n, 0);
  assert.equal(ledger(db, 'question:' + id).count, 0);
});

test('質問の追加予約が取れなければ外部送信を行いません。根拠にない数値を回答に採用しません', async t => {
  const {runtime, ask, db, chats, question} = await setup(t);
  const s = await runtime.wait(runtime.start({mission, iterations: 1, languageRoles: true}));
  assert.ok(s.report);
  const q = {question: 'テストの結果は？', at: s.report.seq};
  question.sources = [q.at];
  question.answer = '987654 回実行しました。';
  const result = await ask(s.id, q);
  assert.equal(result.method, 'record');
  assert.doesNotMatch(result.answer, /987654/);
  const n = chats.length;
  const testState = runtime.state(s.id);
  assert.ok(result.inference?.cost != null);
  testState.plan.config.budget = testState.cost + result.inference.cost;
  db.prepare('UPDATE runs SET state=? WHERE id=?').run(JSON.stringify(testState), s.id);
  const local = await ask(s.id, q);
  assert.equal(local.method, 'record');
  assert.ok(local.reason != null);
  assert.match(local.reason, /残予算/);
  assert.equal(chats.length, n);
  const mock = await runtime.wait(runtime.start({mission, live: false, fault: false, iterations: 1}));
  assert.ok(mock.report);
  assert.equal((await ask(mock.id, {...q, at: mock.report.seq})).method, 'record');
  assert.equal(chats.length, n);
});

test('質問への生成中に重複して送信できず、履歴の削除も精算後まで待ちます', async t => {
  const {runtime, ask, provider, question} = await setup(t);
  const s = await runtime.wait(runtime.start({mission, iterations: 1, languageRoles: true}));
  assert.ok(s.report);
  const q = {question: '検査結果は？', at: s.report.seq, target: 'Observer', requestId: crypto.randomUUID()};
  question.sources = [s.report.seq];
  const release = Promise.withResolvers<void>(),
    called = Promise.withResolvers<void>();
  const complete = provider.complete;
  provider.complete = async request => {
    called.resolve();
    await release.promise;
    return complete(request);
  };
  const response = ask(s.id, q);
  await called.promise;
  try {
    await assert.rejects(ask(s.id, q), /重複|未精算/);
    assert.throws(() => runtime.deleteRun(s.id), /回答を作成中/);
  } finally {
    release.resolve();
  }
  const record = await response;
  assert.ok(record.account);
  assert.equal(record.account.count, 1);
  assert.equal(record.account.pending, 0);
  runtime.deleteRun(s.id);
});

test('Decisions API が利用不可なら生成に切り替え、拒否した判定を課金扱いしません', async t => {
  const {estimate, input, chats, decisions} = await setup(t, {}, {}, () => new Response(null, {status: 403}));
  const result = await estimate(input);
  assert.equal(decisions.length, 1);
  assert.equal(chats.length, 1);
  assert.ok(result.config.planning);
  assert.deepEqual(
    result.config.planning.usage.map(c => c.api),
    ['chat']
  );
  assert.equal(result.resolved, 'matrix');
});

test('CLI はモデルがあれば推定と mission に使用し、--mock では外部推論しません', t => {
  const folder = mkdtempDisposableSync(join(tmpdir(), 'friday-language-'));
  t.after(() => folder.remove());
  const preload = resolve('tests/fixtures/cli-openai.ts');
  // Neither legacy file settings nor shell variables may change the endpoint or credentials.
  writeFileSync(join(folder.path, '.env'), 'OPENAI_API_KEY=retired\nFRIDAY_ADAPTER=./missing.ts\n');
  const env = {OPENAI_API_KEY: 'ignored', FRIDAY_BASE_URL: 'https://invalid.example.org'};
  const cli = (...args: string[]) =>
    execFileSync(
      process.execPath,
      [
        '--import',
        preload,
        resolve('src/cli/cli.ts'),
        ...args,
        '--iterations=1',
        '--budget=0.5',
        '説明会の案内を書いてください。追加査読は不要です。'
      ],
      {cwd: folder.path, env, encoding: 'utf8'}
    );
  assert.match(cli('plan', '--mock'), /推論なし/);
  assert.match(cli('plan'), /実モデルで推定.*[\s\S]*編成 matrix/);
  const output = cli('mission');
  assert.match(output, /編成 matrix/);
  assert.match(output, /予算 0.5 USD 手動/);
  const calls = readFileSync(join(folder.path, 'calls.txt'), 'utf8').trim().split('\n');
  assert.deepEqual(calls, ['ESTIMATE', 'ESTIMATE', 'T1', 'T2', 'T3', 'T4', 'VERIFIER', 'OBSERVER', 'REPORTER']);
  const dir = expectValue(output.match(/output\/[a-f0-9-]{36}/))[0];
  const audit = JSON.parse(readFileSync(join(folder.path, dir, 'audit.json'), 'utf8'));
  assert.equal(audit.state.cost, 8 * 400);
  assert.equal(audit.state.spending.planning, 400);
  assert.equal(audit.state.status, 'completed');
  assert.equal(audit.state.plan.resolved, 'matrix');
});

test('実行中の質問も LLM が即答し、監査では質問費を二重計上せず次の委譲から差し引きます', async t => {
  const {runtime, provider, ask, question} = await setup(t);
  const started = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const complete = provider.complete;
  provider.complete = async request => {
    if (request.task === 'T1') {
      started.resolve();
      await resume.promise;
    }
    return complete(request);
  };
  const budget = 600000;
  const id = runtime.start({mission, budget, languageRoles: true, iterations: 1});
  await started.promise;
  const before = runtime.state(id);
  assert.equal(before.status, 'running');
  assert.ok(before.report);
  const q = {
    question: '進捗を教えてください。',
    at: before.report.seq,
    target: 'Reporter',
    requestId: crypto.randomUUID()
  };
  question.answer = '担当した作業の進捗を確認しています。';
  question.sources = [q.at];
  let answer;
  try {
    answer = await ask(id, q);
    assert.equal(answer.method, 'model');
    assert.ok(answer.inference);
    assert.equal(expectValue(runtime.active.get(id)?.questionUsage).spent, answer.inference.cost);
    assert.deepEqual(runtime.report(id, q.at), before.report);
    assert.equal(runtime.state(id).reserved, before.reserved);
  } finally {
    resume.resolve();
  }
  const s = await runtime.wait(id);
  assert.equal(s.status, 'completed');
  assert.ok(answer.inference);
  const fee = answer.inference.cost;
  assert.ok(s.report && fee != null);
  assert.equal(s.report.observer.remaining, budget - s.cost - fee);
  assert.equal(runtime.list()[0].cost, s.cost + fee);
  const events = runtime.read(id).events.filter(e => e.seq > before.seq);
  assert.ok(events.every(e => e.total + e.reserved + expectValue(e.questionCost) <= budget));
  assert.ok(events.some(e => e.budgetAudit?.budget === budget - fee));
  assert.match(markdown(s.report, runtime.files(id, 1, 1)), /この時点の質問費/);
});
