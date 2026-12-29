import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {reportDocument} from '../../src/reporting/report-export.ts';
import {exportSnapshot, writeReport} from '../../src/reporting/report-files.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {agentActivity} from '../../src/reporting/report-activity.ts';
import {authoredDocument} from '../../src/shared/report-layout.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {documentReplies, mission, passages} from '../fixtures/document-quality.ts';
import {fakeProvider, searchResponse} from '../fixtures/research-fixture.ts';

const clear = {result: 'clear', criterion: 0, section: 0};
const setup = () =>
  fakeProvider(undefined, {
    ...documentReplies([passages.valid, passages.valid, passages.valid, passages.paraphrase]),
    READANSWER: clear,
    READREPORT: clear
  });
const options = {
  mission,
  model: 'gpt-6.2-sol',
  languageRoles: true,
  agentTools: false,
  budget: 5000000,
  iterations: 1,
  seconds: 600
};

test('最終報告の付録だけに個体ごとの実績を載せ、回答・査読された本文・監査・費用を変えません', async t => {
  const {provider, chats} = await setup();
  const runtime = new Runtime({dir: ':memory:', provider, pace: 0});
  const folder = mkdtempSync(join(tmpdir(), 'friday-activity-'));
  t.after(() => {
    runtime.close();
    rmSync(folder, {force: true, recursive: true});
  });
  for (const strategy of ['single', 'hierarchical']) {
    const state = await runtime.wait(runtime.start({...options, strategy, finalReview: 'independent'}));
    assert.equal(state.status, 'completed');
    const original = runtime.read(state.id);
    const calls = chats.length;
    const snapshot = expectValue(exportSnapshot(runtime.db, state.id));
    const authored = authoredDocument(snapshot.report);
    assert.deepEqual(authored, authoredDocument(expectValue(state.report)));
    assert.equal(JSON.stringify(authored).includes('担当別の活動'), false);
    assert.deepEqual(exportSnapshot(runtime.db, state.id, state.seq, {activity: false}), {
      report: snapshot.report,
      files: snapshot.files
    });
    const document = reportDocument(snapshot.report, snapshot.files, snapshot.activity);
    assert.equal(document.sections.at(-1)?.id, 'activity');
    assert.deepEqual(document.sections.slice(0, -1), reportDocument(snapshot.report, snapshot.files).sections);
    await writeReport(folder, snapshot);
    const md = readFileSync(join(folder, 'report.md'), 'utf8');
    assert.ok(md.includes(passages.paraphrase));
    assert.ok(md.includes('## 担当別の活動'));
    const appendix = md.split('## 担当別の活動')[1].split('\n\n[')[0];
    assert.match(appendix, /回答.*査読/);
    assert.match(appendix, /報告書.*査読/);
    assert.match(appendix, /ローカル.*見出し.*8件すべて/);
    assert.match(appendix, /報告書「規程の要点」/);
    if (strategy === 'single') assert.match(appendix, /Generalist.*原稿.*論点.*採用/);
    assert.doesNotMatch(appendix, /開封|返金|キット|甲|通知期限/);
    for (const {summary} of expectValue(snapshot.activity).rows) assert.match(summary, /^[^。]+。(?:[^。]+。)?$/u);
    assert.equal(appendix.match(/Generalist/g)?.length ?? 0, strategy === 'single' ? 1 : 0);
    assert.equal(appendix.match(/UserReviewer/g)?.length ?? 0, strategy === 'single' ? 0 : 3);
    assert.equal(chats.length, calls);
    assert.deepEqual(runtime.read(state.id), original);
  }
});

test('見積もり・未送信・見送り・通知だけでは実績や後続での利用を示さず、再編前の担当を維持します', async t => {
  const {provider} = await setup();
  const r = new Runtime({dir: ':memory:', provider, pace: 0});
  t.after(() => r.close());
  const state = await r.wait(r.start({...options, strategy: 'hierarchical'}));
  const report = expectValue(state.report),
    {events} = r.read(state.id);
  const plan = expectValue(events.find(e => e.definition));
  const finish = expectValue(events.find(e => e.type === 'finish' && e.task === 'T2'));
  const start = expectValue(events.find(e => e.type === 'start' && e.task === 'T2'));
  const receive = expectValue(
    events.find(
      e => e.type === 'usage' && e.task === 'T4' && e.received?.some(link => link.event_id === finish.event_id)
    )
  );
  const secret = '公開しない原文・内部指示';
  const revised = structuredClone(state.plan);
  const task = expectValue(revised.tasks.find(t => t.id === 'T2'));
  Object.assign(task, {agent: 'other', instance: 'other', primaryRole: 'Analyst', name: secret, perspective: secret});
  const seen = [
    plan,
    {...start, type: 'role_skipped', text: secret},
    {...start, type: 'start', text: secret},
    {
      ...finish,
      text: secret,
      sent: [
        {
          event_id: finish.event_id,
          task: 'T2',
          from: 'writer',
          to: 'lead',
          target: 'T4',
          kind: 'notice',
          id: 'n',
          priority: 1
        }
      ]
    }
  ];
  assert.equal(agentActivity(report, seen.slice(0, 3), taxonomy), undefined);
  const writer = expectValue(agentActivity(report, seen, taxonomy)).rows[0];
  assert.match(writer.name, /Worker/);
  assert.equal(writer.summary, '原稿を執筆しました。');
  const call = expectValue(
    events.find(e => e.type === 'model_call' && e.task === receive.task && e.purpose === 'generation')
  );
  const wrong = {...receive, received: [{task: 'T2', kind: 'draft', event_id: 'unknown'}]};
  assert.equal(expectValue(agentActivity(report, [...seen, call, wrong], taxonomy)).rows[0].summary, writer.summary);
  assert.match(
    expectValue(agentActivity(report, [...seen, call, receive], taxonomy)).rows[0].summary,
    /統括責任者への入力/
  );
  const checkpoint = {...report, status: 'paused', rev: 2, seq: report.seq + 2};
  const after = [
    ...seen,
    {...plan, type: 'replan', definition: revised, rev: 2, seq: report.seq + 1},
    {...finish, rev: 2, seq: checkpoint.seq, instance: 'other', reusedFrom: 1},
    {...finish, rev: 2, seq: checkpoint.seq + 1, instance: 'other'},
    {...finish, rev: 2, seq: checkpoint.seq, instance: 'other', run_id: 'elsewhere'}
  ];
  const reused = expectValue(agentActivity(checkpoint, after, taxonomy));
  assert.equal(reused.rows.length, 1);
  assert.match(reused.rows[0].summary, /旧版.*再利用/);
  assert.equal(reused.rows[0].name, writer.name);
  const updated = expectValue(agentActivity({...checkpoint, seq: checkpoint.seq + 1}, after, taxonomy));
  assert.deepEqual(
    updated.rows.map(row => row.name.split(' ')[0]),
    ['Worker', 'Analyst']
  );
  assert.ok(!JSON.stringify(updated).includes(secret));
});

test('同じ入口から、模擬実行と外部推論なしで実測した成果を区別します', async t => {
  const runtime = new Runtime({dir: ':memory:', pace: 0});
  t.after(() => runtime.close());
  const run = async (mission: string) => {
    const s = await runtime.wait(runtime.start({mission, strategy: 'single', budget: 50000, iterations: 2}));
    assert.equal(s.status, 'completed');
    return expectValue(exportSnapshot(runtime.db, s.id)?.activity);
  };
  const mock = await run('簡単な案内を作ってください。');
  assert.match(mock.title, /模擬/);
  assert.doesNotMatch(JSON.stringify(mock), /採用|件合格/);
  const local = await run('文章の文字数と頻出語を調べてください。\n原文：sample sample text');
  assert.doesNotMatch(JSON.stringify(local), /模擬|sample|モデル/);
  assert.match(local.rows[0].name, /Generalist.*ローカル/);
  assert.match(local.rows[0].summary, /文字数.*頻度.*集計.*採用/);
});
function searchResult(title: string, claim: string) {
  const result = searchResponse();
  const message = expectValue(result.output.find(o => o.type === 'message')?.content?.[0]);
  message.text = claim + '[1]';
  Object.assign(message.annotations[0], {title, start_index: claim.length, end_index: message.text.length});
  return result;
}

test('調査の文は実際の公開出典に結び付け、別の命題・秘密・引用に結び付かない文を流用しません', async t => {
  const cases = [
    ['図書館の開館日', '図書館の開館カレンダー', '月曜は休館です。'],
    ['展望台の受付時間', '展望台の案内', '最終受付は午後四時です。']
  ];
  const reports = [];
  for (const [topic, title, claim] of cases) {
    const {provider, chats, searches} = await fakeProvider(() => searchResult(title, claim));
    const r = new Runtime({dir: ':memory:', pace: 0, provider});
    t.after(() => r.close());
    const s = await r.wait(
      r.start({...options, mission: topic + 'を Web 検索で調査してください。', strategy: 'hierarchical'})
    );
    assert.equal(s.status, 'completed');
    const calls = [chats.length, searches.length];
    const snapshot = expectValue(exportSnapshot(r.db, s.id));
    const row = expectValue(snapshot.activity?.rows.find(row => row.name.startsWith('Researcher')));
    assert.ok(row.summary.includes('「' + title + '」'));
    assert.ok(row.summary.includes('「' + claim.slice(0, -1) + '」'));
    assert.match(row.summary, /報告しました。/);
    assert.doesNotMatch(row.summary, /https?:|\[1\]/);
    reports.push(row.summary);
    const {events} = r.read(s.id);
    assert.deepEqual(
      events.filter(e => e.type === 'finish' && e.research).map(e => e.research?.citations),
      [1]
    );
    const restricted = structuredClone(events);
    for (const e of restricted)
      if (e.definition) e.definition.attachments = [{name: '資料.txt', size: 1, inputTokens: 1, kind: 'text'}];
    const withheld = expectValue(agentActivity(snapshot.report, restricted, taxonomy, r.db));
    assert.ok(!JSON.stringify(withheld).includes(title));
    assert.match(JSON.stringify(withheld), /公開できる調査内容は確認できません/);
    assert.deepEqual([chats.length, searches.length], calls);
  }
  assert.notEqual(reports[0], reports[1]);
  assert.doesNotMatch(reports[0], /展望台/);
  assert.doesNotMatch(reports[1], /図書館/);
  const {provider} = await fakeProvider(() =>
    searchResult('公開案内', '根拠のない主張です。連絡先はexample@example.invalidです。')
  );
  const r = new Runtime({dir: ':memory:', provider, pace: 0});
  t.after(() => r.close());
  const s = await r.wait(r.start({...options, mission: 'Web 検索で調査してください。', strategy: 'hierarchical'}));
  const result = expectValue(exportSnapshot(r.db, s.id)?.activity);
  assert.match(JSON.stringify(result), /公開案内/);
  assert.doesNotMatch(JSON.stringify(result), /example|連絡先|根拠のない主張/);
});

test('同じ出典数でも調査担当ごとに参照先と結果を記し、範囲が異なる引用を結び付けません', async t => {
  const cases = [
    ['貸出案内', '貸出期間は一週間です。', '[資料](https://example.com/source)'],
    ['休館案内', '次回の休館日は水曜日です。', '[1]'],
    ['予約案内', '予約は不要です。', '[資料](https://example.invalid/other)']
  ];
  let calls = 0;
  const {provider} = await fakeProvider(() => {
    const [title, claim, link] = cases[calls++];
    const result = searchResult(title, claim);
    const item = expectValue(result.output.find(o => o.type === 'message')?.content?.[0]);
    item.text = claim + link;
    item.annotations[0].end_index = item.text.length;
    return result;
  });
  const runtime = new Runtime({dir: ':memory:', provider, pace: 0});
  t.after(() => runtime.close());
  const state = await runtime.wait(
    runtime.start({
      ...options,
      strategy: 'hierarchical',
      mission: 'Researcher 3名で Web 検索して利用条件を調査してください。'
    })
  );
  assert.equal(state.status, 'completed');
  const rows = expectValue(exportSnapshot(runtime.db, state.id)?.activity).rows.filter(r =>
    r.name.startsWith('Researcher')
  );
  assert.equal(rows.length, 3);
  assert.equal(calls, 3);
  for (const row of rows) {
    const e = expectValue(runtime.read(state.id).events.find(e => e.seq === row.sources[0]));
    assert.equal(e.research?.citations, 1);
    const data = JSON.parse(runtime.textFiles(state.id, e.rev, e.iteration)[expectValue(e.files?.[0])]);
    const source = data.citations[0].title;
    assert.ok(row.summary.includes('「' + source + '」'));
    assert.ok(row.summary.includes(data.perspective));
    for (const [label, statement] of cases)
      assert.equal(row.summary.includes(statement.slice(0, -1)), source === label && label !== '予約案内');
    if (source === '予約案内') assert.match(row.summary, /要約は確認できません/);
  }
  assert.equal(calls, 3);
});

test('Single で調査と制作を兼ねても、調査結果と採用されたファイルを同じ担当に帰属させます', async t => {
  const {provider, searches} = await fakeProvider(() => searchResult('展示室案内', '同時に入場できるのは十人です。'));
  const runtime = new Runtime({
    dir: ':memory:',
    provider,
    pace: 0,
    runner: async () => [{name: '保存試験', target: 'T2', ok: true}]
  });
  t.after(() => runtime.close());
  const state = await runtime.wait(
    runtime.start({
      ...options,
      strategy: 'single',
      mission: 'Web 検索して展示室の来場者数を記録するカウンターアプリを作成してください。'
    })
  );
  assert.equal(state.status, 'completed');
  const {rows} = expectValue(exportSnapshot(runtime.db, state.id)?.activity);
  assert.equal(rows.filter(r => r.name.startsWith('Generalist')).length, 1);
  assert.ok(!rows.some(r => /Researcher|ToolMaker/.test(r.name)));
  const agent = expectValue(rows.find(r => r.name.startsWith('Generalist')));
  assert.match(agent.summary, /展示室案内.*十人.*HTMLファイル.*最終版に採用/);
  assert.equal(agent.sources.length, 2);
  assert.equal(searches.length, 1);
});
