import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {TestContext} from 'node:test';
import test from 'node:test';
import type {RuntimeOptions} from '../../src/contracts/index.ts';
import {answerWithLanguage, askReport, questionView} from '../../src/reporting/report-questions.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const mission =
  'Researcher 2 名で Web 検索し、緊急の優先度とフィルターのあるタスク管理アプリを作成してください。スマホでの操作と誤操作の取り消しを利用者の観点で評価してください。';
const runner = async () => [
  {name: '描画', ok: true, target: 'T2'},
  {name: '再表示', ok: true, target: 'T3'}
];
const inspectUser = async () => [1, 2, 3, 4, 5].map(i => ({name: '操作確認 ' + i, ok: true}));
const setup = (t: TestContext, options: RuntimeOptions = {}) => {
  const r = new Runtime({dir: ':memory:', runner, inspectUser, ...options});
  t.after(() => r.close());
  return r;
};

test('Reporter は本文の回答を優先し、不足する事実だけを Manager・Observer に照会します', async t => {
  const r = setup(t);
  const s = await r.wait(r.start({mission, budget: 200000, fault: false}));
  assert.equal(s.status, 'completed');
  const ask = (question: string) => askReport(r.db, s.id, {at: s.seq, question});
  const spending = ask('いくら使いましたか？');
  assert.deepEqual(spending.consulted, []);
  assert.match(spending.answer, /使用済み.*残額/);
  assert.equal(spending.section, '費用と残予算');
  assert.deepEqual(ask('どう使うのですか？').consulted, []);
  const web = ask('Researcher は Web 検索を実行しましたか？');
  assert.deepEqual(web.consulted, []);
  assert.match(web.answer, /外部 Web 検索は 0 回.*模擬調査は 2 件/);
  const models = ask('どのモデルを使いましたか？');
  assert.deepEqual(models.consulted, ['Manager']);
  assert.match(models.answer, /mock-decisions/);
  assert.match(models.answer, /researcher-1/);
  const decisions = ask('System 1 は Decisions API を使いましたか？');
  assert.match(decisions.answer, /模擬判定.*外部への送信はありません/);
  const checks = ask('具体的な検査項目は？');
  assert.deepEqual(checks.consulted, ['Observer']);
  assert.match(checks.answer, /描画\(合格/);
  const accounts = ask('エージェント別の費用は？');
  assert.ok(accounts.consulted.includes('Observer'));
  assert.match(accounts.answer, /user-reviewer-2/);
  const unknown = ask('明日の昼食は何ですか？');
  assert.deepEqual(unknown.consulted, ['Manager', 'Observer']);
  assert.equal(unknown.known, false);
  assert.match(unknown.answer, /回答できません/);
  assert.ok(unknown.sources.length === 0);
  assert.deepEqual(r.read(s.id).state, s);
  assert.equal(expectValue(r.db.prepare('SELECT count(*) n FROM questions').get()).n, 8);
});

test('個体ごとに役割・作業・呼び出し・費用・引き継ぎ・再検査を復元し、将来の情報を表示しません', async t => {
  let attempts = 0;
  const r = setup(t, {runner: async () => [{name: '再読込', ok: ++attempts > 1, target: 'T3'}]});
  const s = await r.wait(r.start({mission, budget: 200000}));
  const {events} = r.read(s.id);
  const {members} = questionView(r.db, s.id, s.seq);
  const owners = new Set(s.plan.tasks.filter(t => t.quality).map(t => t.instance));
  assert.deepEqual(new Set(members.map(m => m.id)), owners);
  assert.equal(
    members.reduce((n, m) => n + m.cost, 0),
    s.cost
  );
  assert.ok(owners.has('researcher-1') && owners.has('researcher-2') && owners.has('user-reviewer-3'));
  for (const role of ['Worker', 'Researcher', 'UserReviewer']) {
    const peers = members.filter(m => m.role === role);
    assert.ok(peers.length > 1);
    assert.equal(new Set(peers.map(m => m.behavior)).size, peers.length);
    for (const m of peers) {
      const instance = s.plan.formation.instances.find(i => i.id === m.id);
      assert.ok(m.behavior && !m.label.includes(m.behavior));
      assert.ok(instance);
      assert.equal(m.behavior, instance.behavior);
      assert.equal(m.count, peers.length);
      assert.equal(m.ordinal, instance.ordinal);
    }
  }
  for (const m of members) {
    const target = 'agent:' + m.id;
    assert.ok(m.entries.some(e => e.type === 'assignment'));
    assert.ok(m.entries.some(e => e.type === 'call'));
    assert.ok(m.entries.some(e => e.type === 'usage'));
    assert.ok(m.entries.some(e => e.type === 'result'));
    const a = askReport(r.db, s.id, {at: s.seq, question: '何を担当しましたか？', target});
    assert.ok(a.known && a.sources.length > 0);
    assert.ok(a.sources.every(n => events[n - 1].instance === m.id));
    if (m.id === 'researcher-2') {
      assert.match(a.answer, /research-2.json/);
      assert.doesNotMatch(a.answer, /research-1.json/);
    }
  }
  const storage = members.find(m => m.id === 'cases');
  assert.ok(storage);
  assert.deepEqual(
    storage.entries.filter(e => e.type === 'result').map(e => e.iteration),
    [1, 2]
  );
  const at = expectValue(events.find(e => e.type === 'observation')).seq;
  const previous = questionView(r.db, s.id, at);
  assert.equal(previous.records.length, 0);
  assert.ok(previous.members.every(m => m.entries.every(e => e.seq <= at && e.iteration === 1)));
  assert.ok(!previous.members.some(m => m.id === 'advisor'));
  assert.throws(() => askReport(r.db, s.id, {question: '何を担当しましたか？', at, target: 'agent:advisor'}), /質問先/);
  const a = askReport(r.db, s.id, {at, question: '具体的に何を検査しましたか？'});
  assert.match(a.answer, /未達/);
  assert.ok(a.sources.every(n => n <= at));
  assert.doesNotMatch(a.answer, /反復 2/);
  assert.equal(questionView(r.db, s.id, s.seq).records.length, owners.size + 1);
});

test('同じ Solo の兼務を分裂させず、再起動後に質問履歴を復元し、削除時は一緒に消去します', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'friday-questions-'));
  const source = new Runtime({dir, runner});
  const s = await source.wait(source.start({mission: 'Web 検索してタスク管理アプリを作成', strategy: 'single'}));
  const first = questionView(source.db, s.id, s.seq);
  assert.equal(first.members.length, 1);
  assert.deepEqual(new Set(first.members[0].roles), new Set(['Researcher', 'Generalist']));
  const response = askReport(source.db, s.id, {at: s.seq, question: 'どのモデルを使用しましたか？ sk-test-secret'});
  assert.doesNotMatch(JSON.stringify(response), /sk-test-secret/);
  source.close();
  const r = setup(t, {dir});
  const restored = questionView(r.db, s.id, s.seq);
  assert.deepEqual(restored.members, first.members);
  assert.equal(restored.records.length, 1);
  for (const question of ['', null, ' '.repeat(5), 'x'.repeat(501)])
    assert.throws(() => askReport(r.db, s.id, {at: s.seq, question: question as string}));
  for (const at of [0, 1.5, undefined, -1]) assert.throws(() => questionView(r.db, s.id, at as number));
  r.deleteRun(s.id);
  assert.equal(expectValue(r.db.prepare('SELECT count(*) n FROM questions').get()).n, 0);
  assert.throws(() => questionView(r.db, s.id, s.seq), {status: 404});
});

test('検索予定・未確認・実際のツール応答を区別し、質問では API を呼びません', async t => {
  const {provider, searches, chats, decisions} = await fakeProvider();
  const r = setup(t, {provider});
  const s = await r.wait(r.start({mission: '公開資料を Web 検索して要点を調査'}));
  assert.equal(s.status, 'completed');
  const atStart = expectValue(r.read(s.id).events.find(e => e.type === 'plan')).report;
  assert.ok(atStart);
  assert.equal(atStart.research.calls, 0);
  assert.equal(atStart.manager.searches, 1);
  assert.ok(s.report);
  assert.deepEqual(s.report.research, {calls: 1, citations: 1, simulated: 0, pending: 0});
  const before = [searches.length, chats.length, decisions.length];
  const web = askReport(r.db, s.id, {at: s.seq, question: 'Web検索は何回ですか？'});
  assert.match(web.answer, /1 回、出典は 1 件/);
  const source = askReport(r.db, s.id, {at: s.seq, question: '出典はどこですか？'});
  assert.match(source.answer, /example.com\/source/);
  assert.deepEqual([searches.length, chats.length, decisions.length], before);
});

test('同時参加した全員に参加根拠を残し、名指しした個体の記録と共通担当の履歴を区別します', async t => {
  const r = setup(t);
  const s = await r.wait(r.start({mission, budget: 200000, fault: false}));
  const view = questionView(r.db, s.id, s.seq);
  for (const role of ['Reporter', 'Manager', 'Observer']) {
    assert.ok(view.officers[role].length);
    assert.ok(view.officers[role].every(e => e.seq <= s.seq));
  }
  const reviewers = view.members.filter(m => m.role === 'UserReviewer');
  assert.equal(reviewers.length, 3);
  for (const reviewer of reviewers) {
    assert.ok(reviewer.entries.some(e => e.type === 'role_joined'));
    assert.ok(reviewer.entries.some(e => e.type === 'decision'));
    assert.ok(reviewer.entries.some(e => e.type === 'review'));
  }
  const ask = (question: string) => askReport(r.db, s.id, {at: s.seq, question});
  const report = ask('researcher-2 の調査内容と出典は？');
  assert.deepEqual(report.consulted, ['Manager']);
  assert.match(report.answer, /research-2.json.*\n調査の観点/);
  assert.doesNotMatch(report.answer, /research-1/);
  const absent = ask('researcher-3 が使用した費用はいくらですか？');
  assert.match(absent.answer, /researcher-3 の参加記録はありません/);
  assert.doesNotMatch(absent.answer, /\$/);
  const amount = ask('user-reviewer-2 の費用はいくらですか？');
  assert.deepEqual(amount.consulted, ['Observer']);
  assert.match(amount.answer, /^user-reviewer-2/);
  assert.doesNotMatch(amount.answer, /user-reviewer-[13]|予算/);
  const reviews = ask('UserReviewer の所見は？');
  assert.equal(reviews.sources.length, 3);
  assert.doesNotMatch(reviews.answer, /^reviewer　/m);
  assert.match(ask('どんな項目を設計しましたか？').answer, /模擬実行.*割り当て/);
  assert.equal(ask('商品の価格はいくらですか？').known, false);
  assert.equal(ask('画面で顧客番号を検索しましたか？').known, false);
});

test('検索開始から結果確定までを分け、確定後にはその担当の出典だけを参照します', async t => {
  const {provider} = await fakeProvider();
  const r = setup(t, {provider});
  const s = await r.wait(r.start({mission: '公開情報を Web 検索して調査してください。'}));
  const {events} = r.read(s.id);
  const inFlight = events.find(e => e.type === 'model_call' && e.api === 'responses');
  const ask = (at: number, question: string, target?: string) => askReport(r.db, s.id, {at, question, target});
  assert.ok(inFlight);
  assert.match(ask(inFlight.seq, '外部 Web 検索をしましたか？').answer, /結果未確認.*1 件/);
  const pending = questionView(r.db, s.id, inFlight.seq);
  assert.doesNotMatch(JSON.stringify(pending), /example.com|テスト資料の知見/);
  const reply = ask(s.seq, '調査内容と出典は？', 'agent:researcher-1');
  assert.match(reply.answer, /テスト資料の知見.*\n出典.*example.com\/source/);
  assert.ok(reply.sources.every(n => events[n - 1].instance === 'researcher-1'));
  assert.doesNotMatch(JSON.stringify(questionView(r.db, s.id, inFlight.seq)), /example.com|テスト資料の知見/);
});

test('メンションは選択時点の参加者だけに解決し、同じ役割の個体を混同しません', async t => {
  const r = setup(t);
  const s = await r.wait(r.start({mission, budget: 200000, fault: false}));
  const ask = (question: string, options: Partial<import('../../src/contracts/index.ts').Question> = {}) =>
    answerWithLanguage(r, s.id, {at: s.seq, question, ...options});
  const all = await ask('今、誰が何をしていますか？');
  const {members} = questionView(r.db, s.id, s.seq);
  assert.equal(all.target, 'fleet');
  assert.deepEqual(
    all.participants,
    members.filter(m => m.active).map(m => m.id)
  );
  for (const id of all.participants) assert.equal(all.answer.split('(@' + id + ')').length, 2);
  assert.match(all.answer, /T1 設計\(完了\).*T4 統合\(完了\)/);
  const itemized = await ask('各担当の費用はいくらですか？');
  assert.equal(itemized.section, '個体別の記録');
  for (const m of members.filter(m => m.active)) {
    const row = itemized.answer.split('\n').find(text => text.includes('(@' + m.id + ')'));
    assert.ok(row?.includes('$' + (m.cost / 1e6).toFixed(6)), m.id);
  }
  const named = await ask('＠Researcher-2　調査結果と出典は？');
  assert.equal(named.question, '調査結果と出典は？');
  assert.equal(named.target, 'agent:researcher-2');
  assert.ok(!named.participants);
  assert.match(named.answer, /research-2.json/);
  assert.doesNotMatch(named.answer, /research-1.json/);
  assert.equal((await ask('@成果物の作成、何を担当しましたか？')).target, 'agent:author');
  assert.equal((await ask('結果を @Observer 確認してください。')).target, 'Observer');
  assert.equal((await ask('a@example.com の担当は？')).target, 'fleet');
  assert.equal((await ask('@fleet 進捗は？')).target, 'fleet');
  assert.equal((await ask('@Reporter 残額は？')).target, 'Reporter');
  assert.equal(askReport(r.db, s.id, {at: s.seq, question: '@lead 役割は？'}).target, 'agent:lead');
  for (const query of ['@Worker 担当は？', '@researcher-9 担当は？', '@author @cases 進捗は？', '@cases', '@']) {
    await assert.rejects(ask(query), /質問|個体/);
  }
  await assert.rejects(ask('@author 担当は？', {target: 'agent:cases'}), /一致しません/);
  const before = expectValue(r.read(s.id).events.find(e => e.type === 'plan')).seq;
  await assert.rejects(ask('@user-reviewer-2 作業は？', {at: before}), /質問先/);
  assert.ok(!questionView(r.db, s.id, before).records.length);
  assert.equal(questionView(r.db, s.id, s.seq).records.length, 9);
  assert.deepEqual(r.state(s.id), s);
});
