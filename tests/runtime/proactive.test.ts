import assert from 'node:assert/strict';
import type {TestContext} from 'node:test';
import test from 'node:test';
import type {Files, RuntimeOptions} from '../../src/contracts/index.ts';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {markdown} from '../../src/reporting/report-export.ts';
import {exportSnapshot} from '../../src/reporting/report-files.ts';
import {askReport} from '../../src/reporting/report-questions.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {ratingRows} from '../../src/shared/metrics.ts';
import {layoutSections, touchRating} from '../../src/tools/verification/experience.ts';
import {isolatedPage} from '../../src/tools/verification/browser.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {bilingual} from '../fixtures/bilingual-fixture.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const runtime = (t: TestContext, options: RuntimeOptions) => {
  const r = new Runtime({dir: ':memory:', ...options});
  t.after(() => r.close());
  return r;
};
const body =
  '会場の定員は各回120名ですので、受付票に書かれた時間を確認し、開始の15分前に入口にお越しいただき、スタッフに受付番号をお伝えください。';
const heading = '地域交流会の当日のご案内と参加方法について';
const answer = {
  title: '交流会のご案内',
  summary: 'お越しになる前にご確認ください。',
  sections: [
    {heading: heading + '(午前)', body},
    {heading: heading + '(午後)', body: '午後は13時からです。'}
  ]
};
const replies = {
  T1: {title: answer.title, summary: answer.summary, points: ['定員は120名です。'], criteria: ['定員を明記します。']},
  T2: {sections: [{heading: '午前', body: '原稿です。'}]},
  T3: {points: ['受付時間を確認しました。']},
  T4: answer
};
const mission = '地域交流会の参加案内文を作成してください。';
const options = {mission, budget: 1000000, iterations: 5, fault: false};

test('合格後も原稿と区別して最終回答を再評価し、編集と検査だけで見出しと長文を改善します', async t => {
  const {provider, chats, searches} = await fakeProvider(undefined, replies);
  const r = runtime(t, {provider});
  const attachments = [{name: '会合.md', data: Buffer.from('初回だけ参照する記号 XYZ_5').toString('base64')}];
  const s = await r.wait(r.start({...options, mission: 'Web 検索で会場を調べて' + mission, attachments}));
  assert.equal(s.status, 'completed');
  assert.equal(searches.length, 1);
  assert.ok(s.qualityHistory && s.report);
  assert.equal(s.qualityHistory.length, 2);
  assert.deepEqual(new Set(s.plan.improvements), new Set(['reading', 'headings']));
  assert.ok(s.qualityHistory.every(h => h.accepted && h.cost > 0 && h.cost <= h.ceiling));
  const rows = ratingRows(s.report);
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.score > expectValue(row.before)));
  const original = JSON.parse(r.textFiles(s.id, 1, 1)['answer.json']);
  const final = JSON.parse(r.textFiles(s.id, 1, s.iteration)['answer.json']);
  assert.equal(original.sections[0].body, body);
  assert.deepEqual(final.sections, layoutSections(original.sections, {headings: 'number', reading: 'line'}));
  assert.equal(final.sections[0].body.replaceAll('\n', ''), body);
  assert.equal(final.title, original.title);
  assert.equal(final.summary, original.summary);
  const edits = chats.filter(c => c.task === 'T4').slice(1);
  assert.equal(edits.length, 2);
  assert.ok(edits.every(c => c.limit === 800 && !c.prompt.includes('XYZ_5') && !c.prompt.includes('受付番号')));
  const events = r.read(s.id).events;
  assert.deepEqual(
    events.filter(e => e.type === 'start' && e.iteration > 1).map(e => e.task),
    ['T4', 'T5', 'T4', 'T5']
  );
  assert.ok(events.every(e => e.reserved >= 0 && e.total + e.reserved <= s.plan.config.budget));
  assert.equal(s.reserved, 0);
  assert.match(
    askReport(r.db, s.id, {at: s.seq, question: '初回の読みやすさは何点ですか？'}).answer,
    /反復 1.*文の追いやすさ/
  );
  const {report, files} = expectValue(exportSnapshot(r.db, s.id));
  assert.match(markdown(report, files), /120名ですので、  \n受付票/);
  assert.match(askReport(r.db, s.id, {at: s.seq, question: '読みやすさの点数は？'}).answer, /75 点.*90 点/);
});

test('単一構成の改善を最後の反復にまとめ、担当を増やさず、余裕がないときは合格版を保持します', async t => {
  const {provider} = await fakeProvider(undefined, replies);
  const r = runtime(t, {provider});
  const s = await r.wait(r.start({...options, strategy: 'single', iterations: 2}));
  assert.equal(s.status, 'completed');
  assert.equal(s.iteration, 2);
  assert.ok(s.qualityHistory?.[0].proposal.actions);
  assert.equal(s.qualityHistory[0].proposal.actions.length, 2);
  assert.ok(s.qualityHistory[0].accepted);
  assert.ok(s.plan.tasks.filter(t => t.quality).every(t => t.instance === 'solo'));
  const one = await r.wait(r.start({...options, strategy: 'single', iterations: 1}));
  assert.ok(one.qualityStop != null);
  assert.match(one.qualityStop, /反復上限/);
  assert.equal(one.qualityHistory, undefined);
  const {provider: invalid} = await fakeProvider(undefined, {...replies, adjustment: {title: '勝手な変更'}});
  const fallback = runtime(t, {provider: invalid});
  const restored = await fallback.wait(fallback.start(options));
  assert.equal(restored.status, 'completed');
  assert.ok(restored.qualityHistory);
  assert.equal(restored.qualityHistory[0].accepted, false);
  assert.equal(restored.iteration, 1);
  assert.deepEqual(
    JSON.parse(fallback.textFiles(restored.id, 1, restored.iteration)['answer.json']).sections,
    answer.sections
  );
});

test('原文、出力形式、利用者の省略指定を尊重し、変更できない文章には改善を発注しません', async t => {
  const {provider} = await fakeProvider(undefined, replies);
  const r = runtime(t, {provider});
  for (const mission of [
    '案内文を改行なしで作成',
    '案内文を作成。追加のレビュー不要',
    '英文に翻訳してください：招待状です。',
    '詩を作成してください'
  ]) {
    const s = await r.wait(r.start({...options, mission}));
    assert.equal(s.status, 'completed', mission);
    assert.equal(s.qualityHistory, undefined, mission);
    assert.deepEqual(JSON.parse(r.textFiles(s.id, 1, s.iteration)['answer.json']).sections, answer.sections);
  }
  const values = [
    '数値 12,030.45、商品ID 55'.repeat(4),
    'x'.repeat(45) + ' https://example.org/?a,b',
    'A.  B.  C.',
    '山、風、海。\n🌱'.repeat(6)
  ];
  for (const body of values) {
    const [edited] = layoutSections([{heading: '例', body}], {reading: 'paragraph'});
    assert.equal(edited.body.replaceAll('\n', ''), body.replaceAll('\n', ''));
    if (body.includes('https:')) assert.equal(edited.body, body);
  }
});

test('利用者の提案基準を超えた80点でも目標の90点まで具体的な改善を試します', async t => {
  const policy = taxonomy.roles.UserReviewer.fuzzy;
  const runner = async () => [{name: '初期表示', ok: true, target: 'T2'}];
  const inspectUser = async (files: Files) =>
    Array.from({length: 5}, (_, i) => ({
      name: '操作 ' + i,
      ok: true,
      ...(i === 4
        ? {
            fuzzy: touchRating(policy, [
              {width: 320, minSide: files['artifact.txt'].includes('min-height:48px') ? 48 : 44, fits: true}
            ])
          }
        : {})
    }));
  const {provider} = await fakeProvider();
  const r = runtime(t, {runner, inspectUser, provider});
  for (const options of [{strategy: 'hierarchical'}, {strategy: 'single'}, {strategy: 'matrix', allowJoins: false}]) {
    const s = await r.wait(r.start({budget: 1000000, fault: false, ...options}));
    assert.equal(s.status, 'completed');
    assert.deepEqual(s.plan.improvements, ['touch']);
    assert.ok(s.qualityHistory);
    assert.equal(s.qualityHistory[0].before['押しやすさ'], 80);
    assert.equal(s.qualityHistory[0].after['押しやすさ'], 100);
    if (options.strategy === 'single' || options.allowJoins === false) {
      assert.ok(s.plan.tasks.every(t => !t.join));
      assert.ok(!r.read(s.id).events.some(e => e.review));
    }
  }
});

test('追加検査で例外が発生しても、精算済みなら検査に合格した元の成果物を保持します', async t => {
  let calls = 0;
  const runner = async () => {
    if (++calls > 1) throw Error('試験用の検査失敗');
    return [{name: '初期表示', ok: true, target: 'T2'}];
  };
  const inspectUser = async () =>
    Array.from({length: 5}, (_, i) => ({
      name: '操作 ' + i,
      ok: true,
      ...(i === 4
        ? {fuzzy: touchRating(taxonomy.roles.UserReviewer.fuzzy, [{width: 320, minSide: 40, fits: true}])}
        : {})
    }));
  const r = runtime(t, {runner, inspectUser});
  const s = await r.wait(r.start({budget: 1000000, fault: false}));
  assert.equal(calls, 2);
  assert.equal(s.status, 'completed');
  assert.equal(s.reserved, 0);
  assert.equal(s.iteration, 1);
  assert.ok(s.qualityHistory && s.qualityStop != null && s.report?.metrics.costs);
  assert.equal(s.qualityHistory[0].accepted, false);
  assert.match(s.qualityStop, /エラー.*合格済み/);
  assert.ok(s.report.observer.fixed.passed);
  assert.equal(expectValue(s.report.metrics.costs.at(-1))[1], s.cost);
  assert.ok(s.cost <= s.plan.config.budget);
});

test('記録の削除後は元の位置に復元し、再読み込みと次の操作でも内容を保ちます', async t => {
  const {provider} = await fakeProvider(undefined, bilingual);
  const r = runtime(t, {provider});
  const s = await r.wait(
    r.start({...options, mission: 'タスク管理アプリを日英対応で作成し、削除の取り消しに対応してください。'})
  );
  assert.equal(s.status, 'completed');
  assert.ok(s.reports.some(c => c.ok && c.name.includes('取り消し')));
  const files = r.textFiles(s.id, s.rev, s.iteration);
  await isolatedPage(
    files,
    undefined,
    async page => {
      const titles = async () => {
        await page.waitForSelector('.task strong');
        return page.locator('.task strong').allTextContents();
      };
      for (const name of ['一', '二', '三']) {
        await page.fill('#title', name);
        await page.click('#submit');
      }
      const remove = async () => {
        await page.locator('#list li').nth(1).getByRole('button', {name: '削除'}).click();
      };
      await remove();
      assert.deepEqual(await titles(), ['三', '一']);
      await page.click('#restore');
      await page.reload();
      assert.deepEqual(await titles(), ['三', '二', '一']);
      await remove();
      await page.fill('#title', '四');
      await page.click('#submit');
      assert.equal(await page.locator('#restore').count(), 0);
      assert.deepEqual(await titles(), ['四', '三', '一']);
    },
    error => {
      throw error;
    }
  );
});
