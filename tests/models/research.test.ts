import assert from 'node:assert/strict';
import type {TestContext} from 'node:test';
import test from 'node:test';
import {
  checkResearch,
  evidenceBytes,
  evidenceNote,
  findings,
  parseResearch,
  searchFee
} from '../../src/tools/web-search.ts';
import type {Provider, RuntimeOptions} from '../../src/contracts/index.ts';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {plan} from '../../src/planning/planner.ts';
import {resumeReview} from '../../src/runtime/replan.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {members, project} from '../../web/fleet/observatory.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider, searchResponse} from '../fixtures/research-fixture.ts';

const mission = 'Researcher 3名でWeb検索して最新の仕様を調査';
const runner = async () => [{name: '画面', target: 'T2', ok: true}];
const fixture = (t: TestContext, provider: Provider | undefined = undefined, options: RuntimeOptions = {}) => {
  const runtime = new Runtime({dir: ':memory:', provider, runner, ...options});
  t.after(() => runtime.close());
  return runtime;
};

test('分類体系の役割・構造・協調規則・出典を解決し、構成ごとの実行個体を表示する', () => {
  const {structures, topologies, protocols, roles, sources, roleGroups, agents} = taxonomy;
  for (const axis of [structures, topologies, protocols, roles])
    for (const record of Object.values(axis)) {
      assert.ok(record.name && record.definition && record.sources.length);
      for (const id of record.sources) assert.ok(sources[id], id);
    }
  for (const [id, value] of Object.entries(roles)) {
    assert.ok(roleGroups[value.group], id);
    for (const other of value.separateFrom ?? []) assert.ok(roles[other]);
  }
  for (const value of Object.values(taxonomy.concepts))
    for (const cap of value.requires ?? []) assert.ok(taxonomy.concepts[cap]);
  for (const agent of Object.values(agents)) assert.ok(roles[agent.role]);
  for (const [id, s] of Object.entries(structures)) {
    assert.ok(topologies[s.topology]);
    for (const protocol of s.protocols) assert.ok(protocols[protocol]);
    for (const role of s.roles) assert.ok(roles[role]);
    assert.equal(s.stage, 'runtime');
    for (const phrase of [s.name, ...(s.cues || [])]) {
      const p = plan({mission: phrase + 'でタスク管理ツールを作成'});
      assert.equal(p.resolved, id, phrase);
      assert.equal(p.tasks.length, 5);
      assert.ok(p.budgetEstimate);
      assert.ok(p.budgetEstimate.recommended > 0);
      assert.deepEqual(p.issues, []);
      const frame = project(p, []);
      for (const item of members(p)) {
        assert.ok(item.addressable && roles[item.role], item.id);
        assert.deepEqual(
          Object.values(frame.nodes)
            .filter(n => n.instance?.id === item.id)
            .map(n => expectValue(n.task).id)
            .sort(),
          item.tasks.toSorted()
        );
      }
    }
  }
});

test('兼務を重複集計せず、異なる専門性を持つ Worker と同じ定義の Researcher に役割内の番号を付ける', () => {
  const p = plan();
  const summary = (p: Parameters<typeof members>[0]) =>
    members(p).map(i => [i.id, i.ordinal, i.count, i.tasks.join('+')]);
  assert.deepEqual(summary(p), [
    ['lead', 1, 1, 'T1+T4'],
    ['author', 1, 2, 'T2'],
    ['cases', 2, 2, 'T3']
  ]);
  assert.deepEqual(summary({...p, formation: undefined}), summary(p));
  assert.deepEqual(summary(plan({mode: 'single'})), [['solo', 1, 1, 'T1+T2+T3+T4']]);
  assert.deepEqual(summary(plan({mission: '小規模なタスク管理ツール'})), [['solo', 1, 1, 'T1+T2+T3+T4']]);
  assert.deepEqual(summary(plan({mission: '既存のタスク管理ツールを修正'})), summary(p));
  assert.deepEqual(summary(plan({mission})), [
    ['researcher-1', 1, 3, 'R1'],
    ['researcher-2', 2, 3, 'R2'],
    ['researcher-3', 3, 3, 'R3']
  ]);
});

test('Web 検索を命題から判定し、添付だけの指示・検索機能の開発・人数超過・利用不可のモデルでは起動しない', () => {
  for (const [text, count] of [
    ['Web で調査', 1],
    ['2つの観点でWeb検索', 2],
    ['Web検索で並列調査', 2],
    ['三名の調査担当で公式資料を調査', 3],
    ['Researcher ×2 で web search', 2],
    ['Web 検索は不要。最新の事例を調査', 0],
    ['Web 検索機能を搭載したタスク管理ツールを作成', 0],
    ['Web検索して在庫管理アプリを作成', 1]
  ] as const) {
    const p = plan({mission: text});
    assert.equal(p.searches, count, text);
    if (!count) assert.ok(p.issues.length);
  }
  for (const count of ['4', '四', '0'])
    assert.match(plan({mission: 'Researcher ' + count + '名でWeb検索'}).issues.join(), /個体/);
  const attachment = {
    size: 60,
    name: '要件.txt',
    kind: 'text',
    text: 'Web検索し、タスク管理ツールを作成',
    inputTokens: 30
  } as const;
  assert.equal(plan({attachments: [attachment]}).searches, 0);
  assert.ok(plan({mission, attachments: [attachment]}).issues.length);
  assert.equal(plan({mission, mode: 'single'}).searches, 1);
  const catalog = {...taxonomy.catalog, models: taxonomy.catalog.models.map(m => ({...m, webSearch: false}))};
  assert.match(plan({mission}, taxonomy.agents, catalog).issues.join(), /検索対応モデル/);
});

test('Auto は必要な調査観点を重複なく割り当て、人数指定があればそちらを優先する', () => {
  const names = taxonomy.instances.researcher.perspectives.map(p => p.name);
  const selections: [string, number[]][] = [
    ['公式資料と一次資料を確認', [0]],
    ['公式資料と制約を確認', [0, 2]],
    ['導入例と注意点を比較', [1, 2]],
    ['公式資料、導入事例、制約を調査', [0, 1, 2]],
    ['Researcher 2名で公式資料を調査', [0, 1]],
    ['Researcher 3名で導入事例を調査', [0, 1, 2]]
  ];
  for (const [request, indices] of selections) {
    const p = plan({mission: 'Web 検索で' + request});
    assert.deepEqual(p.issues, [], request);
    assert.deepEqual(
      p.tasks.filter(t => t.webSearch).map(t => t.perspective),
      indices.map(i => names[i]),
      request
    );
  }
  const one = plan({mission: 'Researcher 1名で公式資料と事例を Web 検索'});
  assert.equal(one.searches, 1);
  assert.equal(one.tasks[0].perspective, '要点と根拠');
  assert.ok(one.config.budget < plan({mission: '公式資料と事例を Web 検索'}).config.budget);
});

test('Web 検索の実行契約、並列の個体別成果物、検索料、出典検査と通信の再生を確認', async t => {
  const {provider, searches, chats} = await fakeProvider();
  const r = fixture(t, provider, {runner: async () => assert.fail('調査だけのため成果物の試験は対象外')});
  const p = r.preview({mission});
  assert.deepEqual(p.issues, []);
  assert.ok(p.estimate > 3 * searchFee && p.config.budget > p.estimate);
  assert.equal(searches.length, 0);
  const s = await r.wait(r.start({mission}));
  assert.equal(s.status, 'completed');
  assert.equal(s.searchUsed, 3);
  assert.equal(s.searchLimit, 3);
  assert.equal(s.reports.length, 3);
  assert.equal(searches.length, 3);
  assert.equal(chats.length, 0);
  for (const body of searches) {
    assert.equal(body.model, 'gpt-6.2-sol');
    assert.equal(body.max_tool_calls, 1);
    assert.equal(body.parallel_tool_calls, false);
    assert.equal(body.tool_choice, 'required');
    assert.equal(body.tools[0].type, 'web_search');
    assert.equal(body.store, false);
  }
  assert.equal(new Set(searches.map(body => body.input)).size, 3);
  const {events} = r.read(s.id);
  const starts = events.filter(e => e.type === 'start' && expectValue(e.task).startsWith('R'));
  assert.equal(new Set(starts.map(e => e.batch)).size, 1);
  assert.equal(new Set(starts.map(e => e.instance)).size, 3);
  const usage = events.filter(e => e.type === 'usage');
  assert.equal(
    usage.reduce((total, e) => total + expectValue(e.toolCost), 0),
    searchFee * 3
  );
  assert.equal(
    usage.reduce((total, e) => total + expectValue(e.cost), 0),
    s.cost
  );
  assert.ok(s.cost > searchFee * 3 && !s.reserved);
  const files = r.textFiles(s.id, 1, 1);
  for (const t of p.tasks.filter(t => t.webSearch)) {
    const report = JSON.parse(files[t.files[0]]);
    assert.equal(report.perspective, t.perspective);
    assert.equal(report.citations[0].url, 'https://example.com/source');
  }
  for (let i = 0; i <= events.length; i++) {
    const frame = project(s.plan, events.slice(0, i));
    assert.equal(
      Object.values(frame.nodes).reduce((sum, n) => sum + n.cost, 0),
      i ? events[i - 1].total : 0
    );
    assert.equal(frame.nodes.output.artifacts.length, i === events.length ? 4 : 0);
  }
});

test('検索の実行記録が欠けた応答と、実行記録が空の応答を区別して精算します', async t => {
  for (const output of [undefined, null, {}, [{}], [null], []]) {
    const {provider, searches} = await fakeProvider(() => ({...searchResponse(), output}));
    const r = fixture(t, provider);
    const s = await r.wait(r.start({mission: 'Web 検索で調査', iterations: 1}));
    const {events} = r.read(s.id);
    const call = expectValue(events.find(e => e.type === 'model_call' && e.api === 'responses'));
    const usage = events.find(e => e.type === 'usage' && e.api === 'responses');
    const empty = Array.isArray(output) && !output.length;
    assert.equal(s.status, 'failed');
    assert.equal(searches.length, 1);
    assert.equal(s.reserved, empty ? 0 : call.cap);
    assert.equal(s.report?.research?.pending, empty ? 0 : 1);
    assert.equal(
      s.report?.doubts.some(d => d.includes('未精算')),
      !empty
    );
    if (empty) {
      assert.equal(usage?.searchCalls, 0);
      assert.equal(usage?.toolCost, 0);
    } else assert.equal(usage, undefined);
  }
});

test('出典の形式が壊れても、確認できた検索料とトークンは一度だけ計上します', async t => {
  for (const content of [null, [null], [{type: 'output_text', text: '未確認', annotations: {}}]]) {
    const {provider, searches} = await fakeProvider(() => {
      const result = searchResponse();
      return {...result, output: [result.output[0], {type: 'message', content}]};
    });
    const r = fixture(t, provider);
    const s = await r.wait(r.start({mission: 'Web 検索で調査', iterations: 1}));
    const usage = r.read(s.id).events.filter(e => e.type === 'usage' && e.api === 'responses');
    assert.equal(s.status, 'failed');
    assert.equal(searches.length, 1);
    assert.equal(s.reserved, 0);
    assert.equal(s.report?.research?.pending, 0);
    assert.equal(s.report?.research?.calls, 1);
    assert.deepEqual(
      usage.map(e => [e.searchCalls, e.toolCost, e.input, e.output]),
      [[1, searchFee, 110, 50]]
    );
    assert.deepEqual(r.textFiles(s.id, 1, 1), {});
  }
});

test('検索のキャッシュ書き込みも入力使用量と照合し、合計が入力を超えたら精算を保留します', async t => {
  for (const write of [20, 101]) {
    const {provider, searches} = await fakeProvider(() => {
      const result = searchResponse();
      Object.assign(result.usage.input_tokens_details, {cache_write_tokens: write});
      return result;
    });
    const r = fixture(t, provider);
    const s = await r.wait(r.start({mission: 'Web 検索で調査', iterations: 1}));
    const {events} = r.read(s.id);
    const call = expectValue(events.find(e => e.type === 'model_call' && e.api === 'responses'));
    const usage = events.find(e => e.type === 'usage' && e.api === 'responses');
    assert.equal(searches.length, 1);
    assert.equal(s.status, write === 20 ? 'completed' : 'failed');
    assert.equal(s.reserved, write === 20 ? 0 : call.cap);
    if (write === 20) assert.deepEqual([usage?.input, usage?.cached, usage?.write], [110, 10, 20]);
    else assert.equal(usage, undefined);
  }
});

test('検索料金はページ閲覧と区別し、複数検索や実行内容が不明な回答は再送せずに止めます', async t => {
  for (const action of ['open_page', 'find_in_page', 'search', 'unknown']) {
    const {provider, searches} = await fakeProvider(() => {
      const result = searchResponse();
      result.output.splice(1, 0, {type: 'web_search_call', status: 'completed', action: {type: action}});
      return result;
    });
    const r = fixture(t, provider);
    const s = await r.wait(r.start({mission: 'Web 検索で調査'}));
    const accepted = ['open_page', 'find_in_page'].includes(action);
    assert.equal(s.status, accepted ? 'completed' : 'failed');
    const usage = r.read(s.id).events.find(e => e.type === 'usage' && e.api === 'responses');
    assert.ok(usage?.webActions);
    assert.equal(usage.webActions.search, action === 'search' ? 2 : 1);
    assert.equal(usage.toolCost, searchFee * (accepted ? 1 : 2));
    assert.equal(searches.length, 1);
    assert.equal(s.reserved, 0);
  }
});

test('出典・検索の証拠が不足すると使用量を精算して停止する。再検索や疑似引用を行わない', async t => {
  const source = expectValue(searchResponse().output[1].content)[0];
  const valid = {...source, searched: true};
  for (const fields of [
    {url: 'javascript:alert(1)'},
    {url: 'https://user:pw@host.net/'},
    {start_index: -1},
    {end_index: 9999},
    {start_index: 4, end_index: 2},
    {type: 'untrusted'}
  ]) {
    assert.throws(() => parseResearch({...valid, annotations: [{...source.annotations[0], ...fields}]}));
  }
  const {provider, searches} = await fakeProvider(() => {
    const response = searchResponse();
    assert.ok(response.output[1].content);
    response.output[1].content[0].annotations = [];
    return response;
  });
  const r = fixture(t, provider);
  const s = await r.wait(r.start({mission: 'Web 検索で調査'}));
  assert.equal(s.status, 'failed');
  assert.equal(s.reserved, 0);
  assert.equal(searches.length, 1);
  assert.ok(s.cost > searchFee);
  assert.deepEqual(r.textFiles(s.id, 1, 1), {});
  assert.throws(() => parseResearch({...valid, searched: false}));
});

test('調査要約の長さを UTF-8 で制限し、範囲、完全な URL、省略件数を保持します', () => {
  const {tasks} = plan({mission});
  const text =
    '📘対象の条件' +
    '\u0001'.repeat(40) +
    'あ'.repeat(502) +
    'https://example.com/very-long-path/' +
    'い'.repeat(260) +
    '別の条件';
  const urls = Array.from({length: 9}, (_, i) => 'https://example.com/' + i + '/' + 'x'.repeat(i < 2 ? 1 : 1200));
  const citations = urls.map((url, i) => ({
    url,
    title: '資料',
    start: i ? text.length - 4 : 2,
    end: i ? text.length : 7
  }));
  const files = Object.fromEntries(
    tasks.filter(t => t.webSearch).map(t => [t.files[0], JSON.stringify({text, citations, perspective: t.perspective})])
  );
  const records = findings(tasks, files);
  assert.equal(records.length, 3);
  assert.ok(Buffer.byteLength(evidenceNote + JSON.stringify(records)) <= evidenceBytes * records.length);
  for (const data of records) {
    const [first, last] = data.sources;
    assert.equal(data.text.slice(first.start, first.end), '対象の条件');
    assert.equal(last.context, '別の条件');
    assert.doesNotMatch(data.text, /https?:/);
    assert.ok(data.sources.every(s => urls.includes(s.url)));
    assert.ok(data.omitted > 0);
    assert.equal(data.omitted + data.sources.length, urls.length);
  }
});

async function sourceCheck() {
  const {provider} = await fakeProvider();
  const mission = 'Web検索して比較報告書を作成し、出典のURLを明記してください。';
  const {tasks} = plan({mission, strategy: 'hierarchical', budget: 2e6}, taxonomy.agents, provider.catalog);
  return (body: string, url: string) => {
    const files = Object.fromEntries(
      tasks
        .filter(t => t.webSearch)
        .map(t => [t.files[0], JSON.stringify({text: '資料', citations: [{url, start: 0, end: 2}]})])
    );
    files['answer.json'] = JSON.stringify({
      markdownVersion: 2,
      title: '比較',
      summary: '概要',
      sections: [{heading: '資料', body}]
    });
    const checks = checkResearch(tasks, files, true, mission);
    return checks.find(c => c.target === 'T4')?.ok;
  };
}

test('Markdown 出典の対になった装飾だけを除き、リンク先の記号や未確認の URL は残します', async () => {
  const check = await sourceCheck();
  const base = 'https://example.com/source';
  for (const [body, url, ok] of [
    ['`' + base + '`', base, true],
    ['**' + base + '**.', base, true],
    ['__' + base + '___。', base + '_', true],
    ['``' + base + '.*``', base + '.*', true],
    [base + '**', base + '**', true],
    ['**' + base + '**', base + '**', false],
    ['`' + base + '.`', base, false],
    ['**' + base + '*', base, false],
    [base + '**', base, false],
    ['**' + base + '** と `https://example.org/other`', base, false]
  ] as const)
    assert.equal(check(body, url), ok, body);
});

test('Markdown 出典の表は本文と同じ規則でセルに分け、セル内の縦線と別の出典も検査します', async () => {
  const check = await sourceCheck();
  const base = 'https://example.com/source';
  const header = '|項目|出典|\n|---|---|\n';
  for (const [body, url, ok] of [
    [header + '|資料|' + base + '|', base, true],
    [header + '|' + base + '|資料|', base, true],
    ['項目|出典\n---|---\n資料|' + base, base, true],
    [header + '|資料|**' + base + '**|', base, true],
    [header + '|資料|' + base + '\\|v|', base + '|v', true],
    [header + '|資料|' + base + '\\|v|', base, false],
    [base + '|v', base + '|v', true],
    [base + '|v', base, false],
    [header + '|' + base + '|https://example.net/unknown|', base, false]
  ] as const)
    assert.equal(check(body, url), ok, body);
});

test('別の統合担当へ調査資料を広げず、模擬調査は検索実績にしません', async () => {
  const {provider} = await fakeProvider();
  const input = {
    mission: 'Web検索で公式資料を確認し、短い比較報告書を作成してください。',
    strategy: 'federated',
    budget: 2e6
  };
  const {tasks} = plan(input, taxonomy.agents, provider.catalog);
  const design = expectValue(tasks.find(t => t.id === 'T1'));
  const editor = expectValue(tasks.find(t => t.id === 'T4'));
  assert.notEqual(editor.duty, design.duty);
  assert.ok(design.evidenceLimit);
  assert.equal(editor.evidenceLimit, undefined);
  const research = expectValue(tasks.find(t => t.webSearch));
  const mock = JSON.stringify({perspective: '練習', text: 'シミュレーション', citations: [], mock: true});
  const [item] = findings([research], {[research.files[0]]: mock});
  assert.equal(item.searches, 0);
  assert.deepEqual(item.sources, []);
});

test('調査併用時は実装前に全調査結果が揃い、設計だけに調査資料を渡す', async t => {
  const {provider, searches, chats} = await fakeProvider();
  const r = fixture(t, provider);
  const s = await r.wait(r.start({mission: '2つの観点で Web 検索しタスク管理ツールを作成'}));
  assert.equal(s.status, 'completed');
  assert.equal(searches.length, 2);
  assert.deepEqual(
    chats.map(c => c.task),
    ['T1', 'T2', 'T3', 'Q1', 'U1', 'T4', 'T2', 'Q1', 'U1', 'T4']
  );
  assert.equal(s.searchUsed, 2);
  assert.match(chats[0].prompt, /公式資料と基本仕様/);
  assert.match(chats[0].prompt, /事例と比較/);
  assert.equal(expectValue(chats[0].prompt.match(/テスト資料の知見/g)).length, 2);
  for (const c of chats.slice(1)) assert.doesNotMatch(c.prompt, /テスト資料の知見/);
  const events = r.read(s.id).events;
  const frame = project(s.plan, events);
  assert.equal(frame.nodes.lead.artifacts.filter(f => f.action === 'READ').length, 2);
  assert.deepEqual(
    frame.trace.receipts.filter(r => r.kind === 'research').map(r => [r.from, r.to]),
    [
      ['researcher-1', 'lead'],
      ['researcher-2', 'lead']
    ]
  );
  assert.deepEqual(frame.trace.issues, []);
  assert.equal(s.reports.filter(q => q.ok).length, 3);
  assert.ok(r.files(s.id, 1, 1)['result.html']);
});

test('役割の指示は全 Worker に渡し、個体の指示は当該個体だけに渡す', async t => {
  const {provider, chats} = await fakeProvider();
  const r = fixture(t, provider);
  const id = r.start();
  r.control(id, 'pause');
  assert.equal((await r.wait(id)).status, 'paused');
  for (const target of ['role:Researcher', 'role:Tool', 'unknown', 'test', 'role:Observer'])
    assert.throws(() => r.control(id, 'steer', '不正な指示先', target));
  r.control(id, 'steer', '両方に渡す', 'role:Worker');
  r.control(id, 'steer', '画面だけに渡す', 'author');
  r.control(id, 'steer', '受入試験だけに渡す', 'cases');
  r.control(id, 'resume');
  const s = await r.wait(id);
  assert.equal(s.status, 'completed');
  assert.equal(s.rev, 2);
  assert.doesNotMatch(s.plan.config.mission, /渡す/);
  assert.deepEqual(
    chats.map(c => c.task),
    ['T1', 'T2', 'T3', 'Q1', 'U1', 'T4', 'T2', 'Q1', 'U1', 'T4']
  );
  for (const {task, prompt} of chats) {
    assert.equal(prompt.includes('両方に渡す'), task === 'T2' || task === 'T3', task);
    assert.equal(prompt.includes('画面だけに渡す'), task === 'T2', task);
    assert.equal(prompt.includes('受入試験だけに渡す'), task === 'T3', task);
  }
  const events = r.read(id).events;
  assert.deepEqual(
    events.filter(e => e.reusedFrom).map(e => e.task),
    ['T1']
  );
  assert.deepEqual(
    events.filter(e => e.type === 'steer').map(e => e.target),
    ['role:Worker', 'author', 'cases']
  );
  const outputs = project(s.plan, events).nodes.output.artifacts;
  assert.equal(outputs.length, 6);
  assert.ok(outputs.some(f => f.name === 'usability-1.json' && f.source.iteration === s.iteration));
});

test('再検索を明示的に確認した個体のみ実行し、他の個体の成果と費用を重複させない', async t => {
  const {provider, searches} = await fakeProvider();
  const r = fixture(t, provider);
  const id = r.start({mission});
  r.control(id, 'pause');
  const first = await r.wait(id);
  assert.equal(first.status, 'paused');
  assert.equal(searches.length, 3);
  r.control(id, 'steer', '緊急時の事例に集中し、資料を絞り込む', 'researcher-2');
  const review = resumeReview(r, r.state(id));
  assert.ok(review);
  assert.equal(review.additional, 1);
  assert.equal(review.fees, searchFee);
  assert.deepEqual(review.targets, ['researcher-2']);
  assert.throws(() => r.control(id, 'resume'), /確認/);
  assert.equal(r.state(id).status, 'paused');
  r.control(id, 'steer', '公的資料に限定', 'role:Researcher');
  const all = resumeReview(r, r.state(id));
  assert.ok(all);
  assert.equal(all.additional, 3);
  assert.ok(all.reserve > all.remaining);
  assert.throws(() => r.control(id, 'resume', '', 'fleet', all), /残予算/);
  r.control(id, 'undo');
  assert.throws(() => r.control(id, 'resume', '', 'fleet', review), /確認/);
  assert.equal(searches.length, 3);
  r.control(id, 'resume', '', 'fleet', expectValue(resumeReview(r, r.state(id))));
  const s = await r.wait(id);
  assert.equal(s.status, 'completed');
  assert.deepEqual(s.plan.features.operations, first.plan.features.operations);
  assert.equal(s.plan.config.budget, first.plan.config.budget);
  assert.equal(s.searchUsed, 4);
  assert.equal(searches.length, 4);
  assert.match(expectValue(searches.at(-1)).input, /事例と比較/);
  assert.match(expectValue(searches.at(-1)).input, /緊急時の事例に集中/);
  assert.doesNotMatch(expectValue(searches.at(-1)).input, /公的資料に限定/);
  const events = r.read(id).events;
  assert.deepEqual(
    events.filter(e => e.reusedFrom).map(e => e.instance),
    ['researcher-1', 'researcher-3']
  );
  assert.equal(events.filter(e => e.type === 'usage' && e.api === 'responses').length, 4);
  assert.equal(events.filter(e => e.type === 'usage' && e.api === 'decisions').length, 4);
  assert.equal(expectValue(events.find(e => e.type === 'resume')?.approval).additional, 1);
  for (const name of ['research-1.json', 'research-3.json'])
    assert.equal(r.textFiles(id, 1, 1)[name], r.textFiles(id, 2, 1)[name]);
  const frame = project(s.plan, events);
  assert.equal(frame.nodes.output.artifacts.length, 4);
  assert.equal(frame.nodes.research2.cost, frame.nodes.research1.cost * 2);
});

test('モックでは外部検索せず、Web 調査を模した結果と UI 個体への変更を確認できる', async t => {
  const r = fixture(t);
  const id = r.start({mission: '2つの観点で Web 検索しタスク管理ツールを作成', fault: false});
  r.control(id, 'pause');
  await r.wait(id);
  r.control(id, 'steer', '見出しを「週末のタスク」', 'author');
  r.control(id, 'resume');
  const s = await r.wait(id);
  assert.equal(s.status, 'completed');
  assert.equal(s.searchUsed, 0);
  const files = r.textFiles(id, 2, 1);
  assert.equal(files['result.html'], undefined);
  assert.match(expectValue(s.plan.tasks.find(t => t.agent === 'author')).instructions.join(), /週末のタスク/);
  for (const name of ['research-1.json', 'research-2.json']) {
    const report = JSON.parse(files[name]);
    assert.equal(report.mock, true);
    assert.deepEqual(report.citations, []);
  }
});

test('標準作成では調査を省き、出典や競合比較を求める命題だけで調査を提案します', () => {
  const basic = '一般的なタスク管理ツールを作成してください。';
  const p = plan({mission: basic});
  assert.equal(p.searches, 0);
  assert.ok(p.researchReason != null && p.observer);
  assert.match(p.researchReason, /外部資料の確認を求める指定はありません/);
  assert.ok(p.observer.focus.includes(p.researchReason));
  for (const demand of [
    '競合製品の共通機能を比較し、',
    '最新の仕様を確認し、',
    'Researcher を参加させて、',
    '公式資料を参考に、'
  ]) {
    const next = plan({mission: demand + basic});
    assert.equal(next.searches, 1, demand);
    assert.equal(next.tasks[0].role, 'Researcher');
    assert.deepEqual(expectValue(next.tasks.find(t => t.id === 'T1')).deps, ['R1']);
    assert.ok(next.researchReason != null);
    assert.match(next.researchReason, /Researcher/);
    assert.equal(next.issues.length, 0);
  }
  for (const constraint of ['Web 検索不要。', '添付のみで', '外部調査はしない。', 'オフラインで']) {
    const restricted = plan({mission: constraint + '最新の仕様を確認し、' + basic});
    assert.equal(restricted.searches, 0, constraint);
    assert.ok(restricted.researchReason != null);
    assert.match(restricted.researchReason, /指定を優先/);
  }
});
