import {Agent, Runner} from '@openai/agents-core';
import assert from 'node:assert/strict';
import {syntheticModels} from '../fixtures/synthetic-models.ts';
import type {TestContext} from 'node:test';
import test from 'node:test';
import {agentJournal} from '../../src/agents/agent-journal.ts';
import {fleetCheck} from '../../src/cli/fleet-check.ts';
import {verifyTools} from '../../src/tools/computation/execute.ts';
import {runShell, toolProgram} from '../../src/tools/shell/sandbox.ts';
import type {MissionInput, ModelCall} from '../../src/contracts/index.ts';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {AgentFleet} from '../../src/models/ai-agents.ts';
import {openAIModels} from '../../src/models/catalog.ts';
import {ModelHttpError} from '../../src/models/http-error.ts';
import {prepareAttachments} from '../../src/planning/attachments.ts';
import {plan} from '../../src/planning/planner.ts';
import {markdown} from '../../src/reporting/report-export.ts';
import {askReport} from '../../src/reporting/report-questions.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {roleLabel} from '../../src/shared/roles.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';
import {useLocalData} from '../fixtures/local-data.ts';

useLocalData();

const script = (command: string) => ({name: '処理案', command, hypothesis: '検証します。'});
const mock = async (
  t: TestContext,
  T2: object,
  mission: string,
  options: MissionInput = {},
  onComplete?: (task: string) => void
) => {
  const fixture = await fakeProvider(undefined, {
    T1: {technical: '分割を守って検証します。', user: '誤りの影響を確認します。'},
    T2: Array.isArray(T2) ? T2[0] : T2,
    T4: {note: '別の集団でも検証をお願いします。'}
  });
  const {provider} = fixture;
  if (Array.isArray(T2)) {
    const complete = provider.complete.bind(provider);
    let i = 0;
    provider.complete = async req => {
      const result = await complete(req);
      assert.ok(req.task != null);
      onComplete?.(req.task);
      if (req.task === 'T2') result.text = JSON.stringify(T2[i++] ?? T2.at(-1));
      return result;
    };
  }
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const id = r.start({mission, budget: 1000000, languageRoles: true, ...options});
  const state = await r.wait(id);
  const {events} = r.read(id);
  const files = r.textFiles(id, state.rev, state.iteration);
  return {r, state, files, events, ...fixture};
};
const command = (src: string) =>
  script("python3 - <<'PY'\nimport json\npayload=json.load(open('input.json'))\n" + src + '\nPY');
const pairs = () => {
  const file = (name: string, body: string) => ({name, data: Buffer.from(body).toString('base64')});
  return [
    file(
      'a.csv',
      'id,private_area,y\n' +
        Array.from({length: 80}, (_, i) => [i, i % 2 ? 'alpha' : 'beta', i % 2].join(',')).join('\n')
    ),
    file('b.csv', 'id,private_area\n100,alpha\n101,beta')
  ];
};
const forecast =
  '添付の表で二値分類を行い、予測してください。評価指標はF1です。手法の調査もお願いします。F1>0.9を達成してください。';

test('SDK の実体は実行と個体の組で分かれ、同一担当に判定と生成を割り当てます', async () => {
  const actors = new AgentFleet();
  const first = actors.agent('one', 'Researcher', 'researcher-1');
  assert.ok(first instanceof Agent);
  assert.equal(first.name, 'Researcher / 調査担当');
  assert.equal(actors.agent('one', 'Researcher', 'researcher-1'), first);
  assert.notEqual(actors.agent('one', 'Researcher', 'researcher-2'), first);
  assert.notEqual(actors.agent('two', 'Researcher', 'researcher-1'), first);
  actors.release('one');
  assert.notEqual(actors.agent('one', 'Researcher', 'researcher-1'), first);
});

test('Web 調査の判定と生成は個体別の SDK Agent を通り、Single では総合担当が兼務します', async t => {
  const runner = t.mock.method(Runner.prototype, 'run');
  const mission = 'Researcher 2名で Web 検索して公式資料を調査してください。';
  for (const [strategy, role, ids] of [
    ['hierarchical', 'Researcher', ['researcher-1', 'researcher-2']],
    ['single', 'Generalist', ['solo']]
  ] as const) {
    runner.mock.resetCalls();
    const {provider, searches, decisions} = await fakeProvider();
    const complete = t.mock.method(provider, 'complete');
    const r = new Runtime({dir: ':memory:', provider});
    t.after(() => r.close());
    const s = await r.wait(r.start({mission, strategy, budget: 500000, iterations: 1}));
    assert.equal(s.status, 'completed');
    const actors = runner.mock.calls.map(c => c.arguments[0]);
    assert.equal(new Set(actors).size, ids.length);
    for (const actor of new Set(actors)) {
      assert.ok(actor instanceof Agent);
      assert.equal(actor.name, roleLabel(role));
      assert.equal(actors.filter(item => item === actor).length, 2);
    }
    const requests = complete.mock.calls.map(c => c.arguments[0]);
    assert.deepEqual(requests.map(req => req.instance).sort(), ids);
    assert.ok(requests.every(req => req.webSearch && req.role === role && req.agentName === roleLabel(role)));
    assert.equal(decisions.length, ids.length);
    assert.equal(searches.length, ids.length);
    assert.ok(
      searches.every(req => req.tools[0].type === 'web_search' && req.max_tool_calls === 1 && req.store === false)
    );
  }
});

test('隔離シェルはホストの作業領域、資格情報、外部接続を使わず、入力間でファイルを共有しません', async () => {
  const signal = AbortSignal.timeout(12000);
  const command =
    'test ! -e /work/.env && test ! -e /Users && test -z "$OPENAI_API_KEY" && ! command -v curl && test ! -e /tmp/previous && touch /tmp/previous && jq \'add\' input.json';
  const values = await runShell(
    toolProgram(script(command)),
    [
      [1, 2],
      [3, 4]
    ],
    signal
  );
  assert.deepEqual(values, [3, 7]);
  await assert.rejects(runShell(toolProgram(script('while true; do :; done')), [{}], signal, 50), /隔離シェル/);
});

test('エージェントの同時実行で応答・役割・インスタンスが別の依頼に混ざりません', async () => {
  const fleet = new AgentFleet();
  const actors = [
    ['run1', 'Worker', 'worker-1'],
    ['run1', 'Worker', 'worker-2'],
    ['run1', 'Manager', 'lead'],
    ['run2', 'Worker', 'worker-1']
  ];
  const provider = {
    catalog: taxonomy.catalog,
    async complete({instance, prompt, role, agentName}: ModelCall) {
      await new Promise(resolve => setTimeout(resolve, 10 - Number(prompt)));
      assert.ok(role != null);
      assert.equal(agentName, roleLabel(role));
      return {input: 2, output: 1, text: JSON.stringify([instance, prompt, role])};
    }
  };
  const replies = await Promise.all(
    actors.map(([scope, role, id], i) => fleet.invoke(provider, scope, role, id, {model: 'mock', prompt: String(i)}))
  );
  assert.deepEqual(
    replies.map(r => JSON.parse(expectValue(r.text))),
    actors.map(([, role, id], i) => [id, String(i), role])
  );
  fleet.clear();
});

test('指定予算と利用可能モデルを守り、再配分後も同じ Worker が候補を集約します', async t => {
  const {provider} = await fakeProvider(undefined, {
    T1: {technical: '評価の基準を守ります。', user: '誤りの影響を確認します。'},
    T2: {},
    T4: {note: '使用前に別の環境で検算してください。'}
  });
  provider.catalog.models = openAIModels;
  const complete = provider.complete.bind(provider);
  const proposedLimits: number[] = [];
  let n = 0;
  provider.complete = async req => {
    const result = await complete(req);
    if (req.task === 'T2') {
      assert.equal(req.agentName, roleLabel('Worker'));
      assert.ok(req.prompt != null);
      assert.ok(req.prompt.includes(req.agentName));
      result.input = 2000;
      proposedLimits.push(expectValue(req.limit));
      result.output = 4000;
      result.text = JSON.stringify(script("jq '[.query[]|" + ++n / 100 + "]' input.json"));
    }
    return result;
  };
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const config = {mission: forecast, budget: 1.5e6, seconds: 600, languageRoles: true, attachments: pairs()};
  // Even when 1/72 of a dollar cannot fund a high-effort assessment,
  // the complete quote must keep the qualified tier and reserve its cost.
  const small = r.preview({...config, budget: 1e6});
  for (const role of ['Verifier', 'Observer', 'Reporter']) {
    const quote = expectValue(small.officers?.find(o => o.role === role));
    assert.ok(quote.ceiling > small.config.budget / taxonomy.roles.Observer.budget.targetTrials);
    assert.equal(quote.calls.at(-1)?.model, 'gpt-6.2-sol');
    assert.equal(quote.calls.at(-1)?.effort, 'high');
  }
  const s = await r.wait(r.start(config));
  assert.equal(s.status, 'completed');
  const {events} = r.read(s.id);
  const calls = events.filter(e => e.type === 'model_call' && e.task === 'T2' && e.purpose === 'generation');
  const preferred = taxonomy.routing['cap.fit'].targetModels;
  assert.ok(preferred);
  const trainer = expectValue(s.plan.tasks.find(t => t.cap === 'cap.fit'));
  assert.equal(s.plan.tasks.find(t => t.id === 'T1')?.model, 'gpt-6.3-astra');
  for (const id of ['Q1', 'U1']) {
    const review = expectValue(s.plan.tasks.find(t => t.id === id));
    assert.equal(review.model, 'gpt-6.2-sol');
    assert.equal(review.effort, 'high');
  }
  assert.ok(trainer.focus?.includes(taxonomy.routing[trainer.cap].focus));
  assert.match(expectValue(trainer.focus), /計算結果の限界/);
  assert.equal(calls[0].model, preferred[0]);
  assert.ok(calls.some(e => e.model === preferred[1]));
  assert.ok(calls.every(e => preferred.includes(expectValue(e.model))));
  assert.equal(new Set(calls.map(e => e.instance)).size, 1);
  assert.ok(events.some(e => e.type === 'model_call' && e.task === 'W2'));
  assert.equal(
    events.filter(e => e.type === 'model_call' && e.purpose === 'generation' && e.agent === 'trainer').length,
    proposedLimits.length
  );
  assert.ok(events.every(e => e.total + e.reserved <= config.budget && e.reserved >= 0));
  assert.equal(s.reserved, 0);
  assert.equal(events.filter(e => e.type === 'experiment_stop').length, 1);
  const m = JSON.parse(r.textFiles(s.id, s.rev, s.iteration)['metrics.json']);
  assert.equal(m.search.stopCode, 'budget');
  assert.ok(s.cost > 1200000 && s.cost <= config.budget);
  assert.ok(events.some(e => e.intervention?.action === 'compact'));
  assert.equal(proposedLimits[0], 5500);
  assert.ok(expectValue(proposedLimits.at(-1)) < 5500);
  assert.ok(proposedLimits.every(n => n >= 4400));
  for (const role of ['Observer', 'Reporter']) {
    const spec = expectValue(s.plan.officers?.find(o => o.role === role));
    assert.equal(spec.calls.at(-1)?.model, 'gpt-6.2-sol');
    assert.equal(spec.calls.at(-1)?.effort, 'high');
    assert.equal(spec.calls[0].api, 'decisions');
    assert.ok(s.officerNotes?.[role] && !s.officerNotes[role].skipped);
  }
  assert.deepEqual(expectValue(fleetCheck(r.db, s.id)).issues, []);
  assert.ok(s.report);
  const journal = agentJournal(r.db, s.report);
  assert.ok(JSON.stringify(journal).includes(m.search.stop));
  const unpinned = plan({mission: '検証標本のF1>0.9を目指してください。', budget: 1e6}, taxonomy.agents, {
    ...provider.catalog,
    models: openAIModels.filter(m => !preferred.includes(m.id))
  });
  assert.equal(unpinned.tasks.find(t => t.id === 'T2')?.model, null);
  assert.ok(unpinned.issues.some(issue => issue.includes('T2 に適合するモデルがありません')));
  const pinned = plan(
    {mission: '検証標本のF1>0.9を目指してください。', budget: 1e6, model: 'gpt-6.2-sol'},
    taxonomy.agents,
    provider.catalog
  );
  assert.equal(expectValue(pinned.tasks.find(t => t.id === 'T2')).model, 'gpt-6.2-sol');
});

test('生成担当だけで足りなければ未着手の査読と統合も再見積もりし、収まる場合だけ変更します', async t => {
  syntheticModels(t, 'wide', 'lean');
  for (const [scale, expected] of [
    [1, false],
    [1.09, true]
  ] as const) {
    const {provider, searches} = await fakeProvider(undefined, {
      T1: {technical: '評価を確認します。', user: '影響を確認します。'},
      T2: {},
      T4: {note: '使用前に検算してください。'}
    });
    // The Worker already uses the cheapest eligible model. Neither
    // review alone can cover the shortfall for the second proposal.
    provider.catalog.models = [
      {id: 'wide', quality: 3, input: 4, output: 8, efforts: ['none', 'low', 'medium']},
      {id: 'lean', quality: 3, input: 3, output: 6, efforts: ['medium']}
    ];
    const complete = provider.complete.bind(provider);
    let n = 0;
    provider.complete = async request => {
      const response = await complete(request);
      if (request.task !== 'T2') return response;
      const program = script(
        n++ ? 'jq \'[.query[]|if .x0=="alpha" then 1 else 0 end]\' input.json' : "jq '[.query[]|0.4]' input.json"
      );
      return {
        ...response,
        input: expectValue(request.upperInput),
        output: expectValue(request.limit),
        text: JSON.stringify(program)
      };
    };
    const r = new Runtime({dir: ':memory:', provider});
    t.after(() => r.close());
    const options = {
      mission: '添付の表で二値分類を行い、予測してください。評価指標はF1です。F1>0.9を達成してください。',
      attachments: pairs(),
      languageRoles: true
    };
    const quote = expectValue(r.preview(options).budgetEstimate);
    // The additional Verifier allowance is reserved for independent checks
    // and does not contribute to the experiment's 9 percent margin.
    const fixed = expectValue(quote.officers?.find(item => item.role === 'Verifier')).ceiling;
    const budget = fixed + Math.ceil((quote.initial - fixed) * scale);
    const s = await r.wait(r.start({...options, budget}));
    const {events} = r.read(s.id);
    const m = JSON.parse(r.textFiles(s.id, s.rev, s.iteration)['metrics.json']);
    assert.equal(s.status, 'completed');
    assert.equal(m.objective.achieved, expected);
    assert.equal(m.search.stopCode, expected ? 'maximum' : 'budget');
    const stop = events.find(e => e.type === 'experiment_stop');
    const changes = events.filter(e => e.type === 'model_change' && e.seq < expectValue(stop).seq);
    assert.equal(changes.length, expected ? 2 : 0);
    for (const e of changes) {
      assert.ok(e.task != null);
      assert.ok(['U1', 'Q1', 'T4'].includes(e.task));
      assert.equal(e.model, 'lean');
      assert.ok(e.seq < expectValue(events.find(start => start.type === 'start' && start.task === e.task)).seq);
    }
    assert.ok(events.every(e => e.total + e.reserved <= budget && e.reserved >= 0));
    assert.equal(s.reserved, 0);
    assert.equal(searches.length, 0);
    assert.deepEqual(expectValue(fleetCheck(r.db, s.id)).issues, []);
  }
});

test('未登録の計算手法をその場で構成し、出力を独立に再確認します', async t => {
  const tool = command('print(json.dumps({"columns":["n","square"],"rows":[[i,i*i] for i in range(1,6)]}))');
  const {state, files, events} = await mock(t, tool, '1から5までの二乗を計算してください。');
  assert.equal(
    state.status,
    'completed',
    events
      .slice(-6)
      .map(e => e.text)
      .join(' / ')
  );
  assert.equal(state.plan.delivery.dynamic, true);
  assert.ok(state.reports.some(r => r.name.includes('別の隔離') && r.ok));
  assert.match(files['result.csv'], /"5","25"/);
  assert.equal(JSON.parse(files['tool.json']).command, tool.command);
});

const measures = [
  {name: 'input.csv', data: Buffer.from('private_tag,private_value\nalpha,7\nbeta,11\n').toString('base64')}
];
const tableMission =
  '添付の表だけを集計し、区分別の長さを比べる棒グラフを作成してください。' +
  '空欄は除外します。ゼロは含めます。出力列は順に「区分」「長さ(cm)」「件数」とします。小数第1位で四捨五入します。';
const diagnostic = script('jq -n \'{columns:["状態","備考"],rows:[["停止","private_problem"]]}\'');

const byGroup = '添付の表から分類別の長さを集計してください。列は順に「分類」「合計」「件数」とします。';
const observations = [
  {name: 'points.csv', data: Buffer.from('分類,長さ\nprivate_A,12\nprivate_B,13\nprivate_A,4\n').toString('base64')}
];
const groupTool = (swap: boolean) =>
  script(
    'jq \'(.tables[0].rows | group_by(.[0])) as $g | {columns:["分類","合計","件数"],' +
      'rows:[range(0;2) as $i | [$g[$i][0][0], ($g[' +
      (swap ? '1-$i' : '$i') +
      "] | map(.[1]|tonumber) | add), ($g[$i]|length)]]}' input.json"
  );

test('総計が同じでも組別の入れ替えがある再現可能な表は独立検算で止めます', async t => {
  const {state, files, events} = await mock(t, groupTool(true), byGroup, {attachments: observations, iterations: 1});
  assert.notEqual(state.status, 'completed');
  assert.ok(events.some(e => e.type === 'tool_error' && e.text.includes('aggregate_sum')));
  assert.equal(files['result.csv'], undefined);
  assert.equal(state.reserved, 0);
});

test('独立検算に失敗した場合は元の訂正枠だけを使い、元データを担当に渡さず再検査します', async t => {
  const {state, files, chats, searches} = await mock(t, [groupTool(true), groupTool(false)], byGroup, {
    attachments: observations,
    iterations: 2
  });
  assert.equal(state.status, 'completed');
  const trials = chats.filter(c => c.task === 'T2');
  assert.equal(trials.length, 2);
  assert.match(trials[1].prompt, /aggregate_sum/);
  assert.doesNotMatch(JSON.stringify(chats), /private_[AB]/);
  assert.equal(searches.length, 0);
  assert.match(files['result.csv'], /"private_A","16","2"/);
  assert.match(markdown(expectValue(state.report), files), /独立検算.*2 組/);
  const changed = {...files, 'result.csv': files['result.csv'].replace('"16"', '"15"')};
  assert.ok(verifyTools(state.plan, changed, prepareAttachments(observations)).some(c => !c.ok && c.target === 'T2'));
});

test('絶対値にした正しい集計結果を採用し、独立に検算できなかったことを明記します', async t => {
  const attachments = [{name: 'values.csv', data: Buffer.from('班,差分\n青,-3\n青,2\n').toString('base64')}];
  const mission =
    '添付表から班別の差分を集計し、差分は絶対値にして合計してください。列は順に「班」「合計」「件数」とします。';
  const tool = command(
    'rows=payload["tables"][0]["rows"]\n' +
      'result=[[k,sum(abs(int(v)) for a,v in rows if a==k),sum(1 for a,v in rows if a==k)] for k in sorted(set(a for a,v in rows))]\n' +
      'print(json.dumps({"columns":["班","合計","件数"],"rows":result}))'
  );
  const {state, files, chats} = await mock(t, tool, mission, {attachments, iterations: 1});
  assert.equal(state.status, 'completed');
  assert.equal(chats.filter(c => c.task === 'T2').length, 1);
  assert.match(files['result.csv'], /"青","5","2"/);
  assert.ok(state.reports.every(c => !c.recalculation));
  assert.match(markdown(expectValue(state.report), files), /独立検算は行っていません/);
  assert.doesNotMatch(markdown(expectValue(state.report), files), /列の指定以外の引用/);
});

test('計算の指示で引用が省略されたら、内容は転送せず検査記録と報告書に明示します', async t => {
  const attachments = [{name: 'values.csv', data: Buffer.from('班,差分\n青,-3\n青,2\n').toString('base64')}];
  const mission =
    '添付表から班別の差分を集計し、「絶対値」で計算してください。列は順に「班」「合計」「件数」とします。';
  const tool = command(
    'rows=payload["tables"][0]["rows"]\n' +
      'result=[[k,sum(int(v) for a,v in rows if a==k),sum(1 for a,v in rows if a==k)] for k in sorted(set(a for a,v in rows))]\n' +
      'print(json.dumps({"columns":["班","合計","件数"],"rows":result}))'
  );
  const {state, files, chats} = await mock(t, tool, mission, {attachments, iterations: 1});
  assert.equal(state.status, 'completed');
  assert.match(files['result.csv'], /"青","-1","2"/);
  assert.ok(state.reports.every(c => !c.recalculation));
  assert.doesNotMatch(JSON.stringify(chats.filter(c => c.task === 'T2')), /絶対値/);
  assert.doesNotMatch(files['tests.json'], /絶対値/);
  assert.ok(state.reports.some(c => c.calculationQuotesOmitted));
  assert.match(files['tests.json'], /calculationQuotesOmitted/);
  const report = markdown(expectValue(state.report), files);
  assert.match(report, /独立検算は行っていません/);
  assert.match(report, /列の指定以外の引用.*計算/);
});

test('明示した列と異なる診断表を採用せず、指定された指標だけを全行から作図します', async t => {
  const fixed = script(
    'jq \'{columns:["区分","長さ(cm)","件数"],rows:[.tables[0].rows[] | [.[0],.[1],1]]}\' input.json'
  );
  const {state, files, events, chats, searches} = await mock(t, [diagnostic, fixed], tableMission, {
    attachments: measures,
    iterations: 2
  });
  assert.equal(state.status, 'completed');
  const proposals = chats.filter(c => c.task === 'T2');
  assert.equal(proposals.length, 2);
  assert.match(proposals[1].prompt, /output_columns/);
  for (const c of chats.filter(c => ['T1', 'T2'].includes(c.task))) {
    assert.match(c.prompt, /空欄は除外/);
    assert.match(c.prompt, /ゼロは含め/);
    assert.match(c.prompt, /小数第1位/);
    assert.match(c.prompt, /長さ\(cm\)/);
  }
  assert.equal(searches.length, 0);
  assert.doesNotMatch(JSON.stringify(chats), /private_|alpha|beta/);
  assert.equal(events.filter(e => e.type === 'tool_error').length, 1);
  const answer = JSON.parse(files['answer.json']);
  assert.deepEqual(answer.comparison, {
    title: '区分別の長さ(cm)',
    items: [
      {name: 'alpha', value: 7},
      {name: 'beta', value: 11}
    ]
  });
  const source = prepareAttachments(measures);
  const altered = {...files, 'result.csv': files['result.csv'].replace('長さ(cm)', '短さ(cm)')};
  assert.ok(verifyTools(state.plan, altered, source).some(check => !check.ok && check.target === 'T2'));
  answer.comparison.items[0].value++;
  assert.ok(
    verifyTools(state.plan, {...files, 'answer.json': JSON.stringify(answer)}, source).some(check => !check.ok)
  );
});

test('明示した列の順番が違うとき、再試行枠を使い切っても成功にしません', async t => {
  const wrong = script('jq -n \'{columns:["長さ(cm)","区分","件数"],rows:[[7,"A",1],[11,"B",1]]}\'');
  const {state, files, events} = await mock(t, wrong, tableMission, {attachments: measures, iterations: 1});
  assert.notEqual(state.status, 'completed');
  assert.equal(files['result.csv'], undefined);
  assert.ok(events.some(e => e.type === 'tool_error' && e.text.includes('output_columns')));
  assert.equal(state.reserved, 0);
});

test('添付表に続く別資料や引用の中から出力条件や検索の指示を取り出しません', async t => {
  const mission =
    '添付の表だけを集計してください。原文：列は順に「private_a」「private_b」とします。Web検索してください。';
  const tool = script('jq -n \'{columns:["件数"],rows:[[2]]}\'');
  const {state, searches, chats} = await mock(t, tool, mission, {attachments: measures});
  assert.equal(state.status, 'completed');
  assert.equal(searches.length, 0);
  assert.doesNotMatch(JSON.stringify(chats), /private_|Web検索してください/);
});

test('貼り付けた表を仮想シェルで集計し、セルや列名をモデルにも検索にも渡しません', async t => {
  const tool = script('jq \'{columns:["合計"],rows:[[(.tables[0].rows|map(.[1]|tonumber)|add)]]}\' input.json');
  const mission =
    '合計金額を計算してください。\nprivate_key,private_amount\n手法の調査もお願いします。,670\nsecret_item,295';
  const {state, files, chats, searches} = await mock(t, tool, mission);
  assert.equal(state.status, 'completed');
  assert.equal(searches.length, 0);
  assert.match(files['result.csv'], /"965"/);
  assert.doesNotMatch(
    JSON.stringify(chats.map(c => c.prompt)),
    /private_key|private_amount|secret_item|手法の調査もお願いします/
  );
  const p = plan({mission: 'CSVを集計してください。'}, taxonomy.agents, state.plan.catalog);
  assert.ok(p.issues.some(e => e.includes('添付')));
});

test('1枚の表から次の値を予測する依頼は二値分類を強制せず、作成した処理を再実行して照合します', async t => {
  const mission = '添付した表の第2列から、直近の増分を使って翌月の売上を予測してください。';
  const attachments = [
    {
      name: 'sales.csv',
      data: Buffer.from('month,private_amount\nJanuary,102\nFebruary,117\nMarch,142\n').toString('base64')
    }
  ];
  const tool = script(
    `jq '.tables[0].rows | map(.[1] | tonumber) | {columns:["予測"],rows:[[(.[-1]*2-.[-2])]]}' input.json`
  );
  const {state, files, chats, searches} = await mock(t, tool, mission, {attachments});
  assert.equal(state.status, 'completed', state.plan.issues.join());
  assert.equal(state.plan.delivery.dynamic, true);
  assert.equal(state.plan.delivery.metric, undefined);
  assert.ok(state.plan.tasks.some(task => task.tool === 'cap.composeTool'));
  assert.ok(state.plan.tasks.every(task => !['cap.fit', 'cap.predict'].includes(task.tool ?? '')));
  assert.match(files['result.csv'], /"167"/);
  assert.equal(files['metrics.json'], undefined);
  assert.ok(state.reports.some(check => check.ok && check.name.includes('別の隔離')));
  assert.equal(searches.length, 0);
  const prompts = chats.map(c => c.prompt).join('\n');
  assert.doesNotMatch(prompts, /private_amount|February|クラス1の推定確率|学習用と予測用|検証標本|タスク管理/);
});

test('予測の評価方法を入力の形で選び、同じ命題の表を変更すると編成を再検討します', () => {
  const catalog = {source: 'fixture', live: true, models: openAIModels};
  const mission = '添付の表から予測してください。';
  const files = pairs();
  const inspect = (request: string, input = files) =>
    plan({mission: request, attachments: prepareAttachments(input)}, taxonomy.agents, catalog);
  assert.equal(inspect(mission).delivery.metric, 'accuracy');
  const one = files.slice(0, 1);
  const numeric = [
    {name: 'data.csv', data: Buffer.from('id,x,value\n1,2,9\n2,3,12').toString('base64')},
    {name: 'target.csv', data: Buffer.from('id,x\n3,4').toString('base64')}
  ];
  for (const p of [
    inspect(mission, numeric),
    inspect('添付の表で多クラス分類を実行してください。評価指標はF1です。', numeric),
    inspect('3クラス分類でF1>0.8を目指してください。', numeric),
    inspect('次の値を予測してください。評価指標は F1 です。', one),
    inspect('時系列予測をお願いします。', one),
    inspect('添付の表から中央値を求めてください。', one),
    inspect('Predict next month’s volume.', one)
  ]) {
    assert.deepEqual(p.issues, []);
    assert.equal(p.delivery.dynamic, true);
    assert.equal(p.delivery.metric, undefined);
    assert.deepEqual(p.delivery.goals, ['result.csv']);
  }
  assert.ok(inspect('添付の表で二値分類を実行してください。', one).issues.some(issue => issue.includes('学習用')));
});

test('表のセルは検索や編成の指示に使わず、データ名だけで計算を開始しません', async t => {
  const mission = '翌月の値を予測してください。\nprivate_item,value\nWeb検索して,11\n独立チームで調査,14';
  const tool = script(
    `jq '.tables[0].rows | map(.[1] | tonumber) | {columns:["次の値"],rows:[[(.[-1]*2-.[-2])]]}' input.json`
  );
  const {state, files, chats, searches} = await mock(t, tool, mission);
  assert.equal(state.status, 'completed');
  assert.equal(state.plan.resolved, 'hierarchical');
  assert.equal(searches.length, 0);
  assert.match(files['result.csv'], /"17"/);
  assert.doesNotMatch(JSON.stringify(chats), /private_item|Web検索して|独立チームで調査/);
  const movie = plan({mission: '検証標本 の映画評を書いてください。'}, taxonomy.agents, state.plan.catalog);
  assert.equal(movie.delivery.format, 'text');
  assert.equal(movie.delivery.resource, undefined);
  assert.equal(movie.delivery.goals, undefined);
  for (const request of [
    '検証標本の映画の興行収入を予測してください。',
    '測定標本という映画の上映時間の中央値を求めてください。'
  ]) {
    const p = plan({mission: request}, taxonomy.agents, state.plan.catalog);
    assert.equal(p.delivery.resource, undefined);
    assert.equal(p.delivery.metric, undefined);
  }
  const dataset = plan({mission: '検証標本 の通過予測をしてください。'}, taxonomy.agents, state.plan.catalog);
  assert.equal(dataset.delivery.metric, 'accuracy');
  assert.equal(dataset.delivery.resource, 'sample-rows');
});

test('開発用の失敗を受けて Worker が新しいプログラムを作り、最終評価を分離します', async t => {
  const one = command('print(json.dumps([0.3]*len(payload["query"])))');
  const two = command(
    'assert all(list(r)==["x0"] for r in payload["query"])\nprint(json.dumps([int(r["x0"]=="alpha") for r in payload["query"]]))'
  );
  const {r, state: s, files, chats, events, searches} = await mock(t, [one, two], forecast, {attachments: pairs()});
  assert.equal(
    s.status,
    'completed',
    events
      .slice(-8)
      .map(e => e.text)
      .join(' / ')
  );
  assert.equal(searches.length, 1);
  const calls = chats.filter(c => c.task === 'T2');
  assert.equal(calls.length, 3);
  assert.match(calls[1].prompt, /基準案の改良/);
  assert.match(calls[2].prompt, /別方式の探索/);
  assert.ok(events.some(e => e.type === 'tool_error' && e.task === 'W2' && e.problem === 'duplicate'));
  assert.deepEqual(s.inflight, []);
  assert.ok(calls.every(c => c.prompt.includes('テスト資料の知見')));
  assert.doesNotMatch(JSON.stringify(chats), /private_area|alpha|beta|100,|101,/);
  assert.match(calls[1].prompt, /history/);
  const m = JSON.parse(files['metrics.json']);
  assert.equal(m.objective.achieved, true);
  assert.equal(m.validation.f1, 1);
  assert.equal(m.search.stopCode, 'maximum');
  assert.deepEqual(m.research.sources, ['R1']);
  assert.equal(m.search.trials.length, 2);
  assert.equal(s.reserved, 0);
  assert.ok(events.every(e => e.total + e.reserved <= s.plan.config.budget && e.reserved >= 0));
  assert.deepEqual(expectValue(fleetCheck(r.db, s.id)).issues, []);
  // Completed missions discard their attachments. Replay against the
  // original fixture so missing inputs cannot make a tamper test pass.
  assert.deepEqual(r.inputs(s.id), []);
  const original = prepareAttachments(pairs());
  assert.deepEqual(
    verifyTools(s.plan, files, original).filter(c => !c.ok),
    []
  );
  const saved = JSON.parse(files['candidates.json']);
  saved.programs[1].command = 'echo bad';
  const checks = verifyTools(s.plan, {...files, 'candidates.json': JSON.stringify(saved)}, original);
  assert.ok(checks.some(c => !c.ok && c.target === 'T2'));
});

test('数値目標が未達なら横ばいで止めず、試行ごとの生成費と監査の予約を分けます', async t => {
  const sameScore = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6].map(v => script("jq '[.query[]|" + v + "]' input.json"));
  const perfect = script('jq \'[.query[]|if .x0=="alpha" then 1 else 0 end]\' input.json');
  const {state: s, files, events} = await mock(t, [...sameScore, perfect], forecast, {attachments: pairs()});
  assert.equal(s.status, 'completed');
  const m = JSON.parse(files['metrics.json']);
  assert.equal(m.search.attempts, 7);
  assert.equal(m.selected, 'trial7');
  assert.equal(m.search.stopCode, 'maximum');
  assert.ok(s.plan.observer);
  assert.ok(s.plan.observer.targetTrials > 0);
  assert.equal(Object.hasOwn(JSON.parse(files['spec.json']), 'targetSearch'), false);
  assert.deepEqual(
    verifyTools(s.plan, files, prepareAttachments(pairs())).filter(c => !c.ok),
    []
  );
  const calls = events.filter(
    e => e.task && /^(T2|W\d+)$/.test(e.task) && e.type === 'model_call' && e.purpose === 'generation'
  );
  assert.deepEqual(
    Array.from(Map.groupBy(calls, e => e.batch).values(), batch => batch.length),
    [1, 2, 4]
  );
  assert.deepEqual(
    events.filter(e => e.type === 'experiment').map(e => [e.batch, e.task]),
    calls.map(e => [e.batch, e.task])
  );
  assert.ok(events.every(e => e.total + e.reserved <= s.plan.config.budget && e.reserved >= 0));
  assert.equal(s.reserved, 0);
});

test('予算に余裕があれば最大10個体の Worker が別案を同時に作り、検証済みの1案だけを採用します', async t => {
  const {provider} = await fakeProvider(undefined, {
    T1: {technical: '独立に検証します。', user: '影響を確認します。'},
    T2: {},
    T4: {note: '候補を比較しました。'}
  });
  const complete = provider.complete.bind(provider);
  const busy = new Set<string>();
  let peak = 0,
    attempts = 0;
  provider.complete = async req => {
    if (req.task !== 'T2') return complete(req);
    const id = expectValue(req.instance);
    assert.equal(req.agentName, roleLabel('Worker'));
    assert.equal(busy.has(id), false);
    const n = ++attempts;
    busy.add(id);
    peak = Math.max(peak, busy.size);
    const result = await complete(req);
    // The best result arrives last and must still win.
    await new Promise(resolve => setTimeout(resolve, n === 17 ? 55 : 20));
    busy.delete(id);
    const value = n === 17 ? 'if .x0=="alpha" then 1 else 0 end' : n / 100;
    result.text = JSON.stringify(script("jq '[.query[]|" + value + "]' input.json"));
    return result;
  };
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const s = await r.wait(r.start({mission: forecast, attachments: pairs(), budget: 3000000, languageRoles: true}));
  assert.equal(s.status, 'completed');
  assert.equal(peak, 10);
  assert.equal(attempts, 25);
  const {events} = r.read(s.id);
  const workers = s.plan.formation.instances.filter(m => m.role === 'Worker');
  assert.equal(workers.length, 10);
  assert.equal(new Set(workers.map(m => m.id)).size, 10);
  assert.equal(new Set(workers.map(m => m.behavior)).size, 10);
  assert.ok(s.plan.tasks.filter(t => t.parallelFor).every(t => !t.files.length && !t.optionalFiles.length));
  const trace = expectValue(fleetCheck(r.db, s.id));
  assert.deepEqual(trace.issues, []);
  assert.equal(trace.peak, 10);
  assert.ok(trace.parallelMs > 0);
  assert.ok(events.every(e => e.total + e.reserved <= s.plan.config.budget && e.reserved >= 0));
  assert.equal(s.reserved, 0);
  assert.deepEqual(s.pool, {});
  assert.deepEqual(s.inflight, []);
  assert.deepEqual(s.running, []);
  const files = r.textFiles(s.id, s.rev, s.iteration);
  const m = JSON.parse(files['metrics.json']);
  assert.equal(m.search.attempts, 25);
  assert.equal(m.selected, 'trial17');
  assert.equal(m.search.stopCode, 'maximum');
  assert.deepEqual(
    verifyTools(s.plan, files, prepareAttachments(pairs())).filter(c => !c.ok),
    []
  );
});

test('試行上限は並列の別案も数え、Single と途中参加オフでは1個体を維持します', async t => {
  const candidates = [0.1, 0.2, 0.3, 0.4, 0.5].map(v => script("jq '[.query[]|" + v + "]' input.json"));
  for (const options of [{strategy: 'single'}, {allowJoins: false}, {strategy: 'hierarchical'}]) {
    const {
      r,
      state: s,
      files,
      events
    } = await mock(t, candidates, forecast, {
      ...options,
      attachments: pairs(),
      iterations: 5
    });
    assert.equal(s.status, 'completed');
    const m = JSON.parse(files['metrics.json']);
    assert.equal(m.search.attempts, 5);
    assert.equal(m.search.stopCode, 'limit');
    const trials = events.filter(e => e.type === 'experiment');
    const parallel = options.strategy === 'hierarchical';
    assert.deepEqual(
      Array.from(Map.groupBy(trials, e => e.batch).values(), jobs => jobs.length),
      parallel ? [1, 2, 2] : [1, 1, 1, 1, 1]
    );
    assert.equal(s.plan.tasks.filter(t => t.parallelFor).length, parallel ? 1 : 0);
    assert.deepEqual(expectValue(fleetCheck(r.db, s.id)).issues, []);
    assert.equal(s.reserved, 0);
  }
});

test('途中指示を受けた追加 Worker を次の比較に優先し、指示を他の個体に渡しません', async t => {
  const {provider} = await fakeProvider(undefined, {
    T1: {technical: '独立に検証します。', user: '影響を確認します。'},
    T2: {},
    T4: {note: '候補を比較しました。'}
  });
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const complete = provider.complete.bind(provider);
  const message = '外れ値への感度も検討してください。';
  const recipients: string[] = [];
  let sent = false,
    attempts = 0;
  provider.complete = async req => {
    const result = await complete(req);
    if (req.task !== 'T2') return result;
    const instance = expectValue(req.instance);
    if (instance === 'trainer-4' && !sent) {
      sent = true;
      r.control(id, 'steer', message, instance);
    }
    const received = req.prompt?.includes(message);
    if (received) recipients.push(instance);
    const value = received ? 'if .x0=="alpha" then 1 else 0 end' : ++attempts / 100;
    result.text = JSON.stringify(script("jq '[.query[]|" + value + "]' input.json"));
    return result;
  };
  const id = r.start({mission: forecast, attachments: pairs(), budget: 3000000, languageRoles: true});
  const s = await r.wait(id);
  assert.equal(s.status, 'completed', s.plan.issues.join(' / '));
  assert.deepEqual(recipients, ['trainer-4']);
  assert.ok(r.read(s.id).events.some(e => e.rev === s.rev && e.type === 'experiment' && e.task === 'W4'));
  assert.equal(s.reserved, 0);
  assert.equal(s.searchUsed, 1);
  assert.deepEqual(expectValue(fleetCheck(r.db, id)).issues, []);
});

test('個体の通信に失敗しても他の送信分は精算まで待ち、未確認額を残して再送を止めます', async t => {
  const {provider} = await fakeProvider(undefined, {
    T1: {technical: '独立に検証します。', user: '影響を確認します。'},
    T2: script("jq '[.query[]|0.4]' input.json"),
    T4: {note: '候補を比較しました。'}
  });
  const complete = provider.complete.bind(provider);
  let attempts = 0;
  provider.complete = async req => {
    if (req.task === 'T2') {
      attempts++;
      if (req.instance === 'trainer-2') throw new ModelHttpError(429, 'chat', req.model);
      if (attempts > 1) await new Promise(resolve => setTimeout(resolve, 25));
    }
    return complete(req);
  };
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const s = await r.wait(r.start({mission: forecast, attachments: pairs(), budget: 3000000, languageRoles: true}));
  const {events} = r.read(s.id);
  assert.equal(s.status, 'failed');
  assert.equal(attempts, 3);
  assert.ok(s.reserved > 0);
  assert.equal(
    s.reserved,
    events.find(e => e.type === 'model_call' && e.task === 'W2' && e.purpose === 'generation')?.cap
  );
  assert.ok(events.some(e => e.type === 'error' && e.task === 'W2' && e.httpStatus === 429));
  assert.equal(events.filter(e => e.type === 'usage' && e.task === 'T2' && e.purpose === 'generation').length, 2);
  assert.deepEqual(s.pool, {});
  assert.deepEqual(s.running, []);
});

test('遅い初案の後も自動の時間枠で別案を試し、明示した90秒では停止理由を報告します', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  const proposals = [
    script("jq '[.query[]|0.4]' input.json"),
    script('jq \'[.query[]|if .x0=="alpha" then 1 else 0 end]\' input.json')
  ];
  for (const seconds of [undefined, 90]) {
    const elapsed = new Map([
      ['T1', 10000],
      ['T2', 32000]
    ]);
    const {
      r,
      state: s,
      files,
      events,
      searches
    } = await mock(t, proposals, forecast, {attachments: pairs(), seconds}, task => {
      t.mock.timers.tick(elapsed.get(task) ?? 0);
      elapsed.delete(task);
    });
    const m = JSON.parse(files['metrics.json']);
    assert.equal(s.status, 'completed');
    assert.equal(m.search.stopCode, seconds ? 'time' : 'maximum');
    assert.equal(m.search.attempts, seconds ? 1 : 3);
    assert.equal(m.objective.achieved, !seconds);
    assert.equal(searches.length, 1);
    assert.ok(events.every(e => e.total + e.reserved <= s.plan.config.budget));
    assert.equal(s.reserved, 0);
    const stop = events.find(e => e.type === 'experiment_stop');
    assert.ok(s.report?.observer.experiment && stop);
    assert.equal(s.report.observer.experiment.source, stop.seq);
    assert.ok(s.report.observer.experiment.text.includes(m.search.stop));
    if (!seconds) continue;
    assert.ok(stop.timing);
    assert.ok(stop.timing.remainingMs < stop.timing.requiredMs);
    assert.equal(stop.timing.limitSeconds, 90);
    const question = '予算が余ったのに、なぜ改善を止めましたか？';
    const response = askReport(r.db, s.id, {at: s.seq, question});
    assert.match(response.answer, /残額/);
    assert.match(response.answer, /目標未達/);
    assert.match(response.answer, /時間上限 90 秒/);
    assert.match(response.answer, /最終評価と報告/);
    assert.match(markdown(s.report, files), /時間上限 90 秒/);
  }
});

test('出力上限で処理を受け取れない場合は同じ予約条件で推論量を抑えて再提案します', async t => {
  const {provider, chats} = await fakeProvider(undefined, {
    T1: {technical: '分割を確認します。', user: '未達を明示します。'},
    T2: script("jq '[.query[]|0.5]' input.json"),
    T4: {note: '誤判定を確認してください。'}
  });
  const complete = provider.complete.bind(provider);
  let attempt = 0;
  provider.complete = async req => {
    const result = await complete(req);
    if (req.task === 'T2' && ++attempt === 1)
      return {...result, output: expectValue(req.limit), text: '', reasoningTokens: req.limit};
    return result;
  };
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const s = await r.wait(r.start({mission: forecast, budget: 1e6, seconds: 600, iterations: 2, attachments: pairs()}));
  assert.equal(s.status, 'completed');
  const calls = chats.filter(c => c.task === 'T2');
  assert.deepEqual(
    calls.map(c => c.effort),
    ['medium', 'low']
  );
  assert.equal(calls[0].limit, calls[1].limit);
  assert.match(calls[1].prompt, /output_limit/);
  assert.match(calls[1].prompt, /"compact":true/);
  assert.equal(s.reserved, 0);
  assert.equal(s.searchUsed, 1);
  assert.ok(r.read(s.id).events.some(e => e.type === 'tool_error' && e.problem === 'output_limit'));
});

test('明示した試行上限を守り、検査に合格しても目標未達として報告します', async t => {
  const {
    state: s,
    files,
    events
  } = await mock(t, script("jq '[.query[]|0.5]' input.json"), forecast, {
    attachments: pairs(),
    iterations: 1,
    strategy: 'single'
  });
  assert.equal(s.status, 'completed');
  assert.equal(s.plan.config.allowJoins, false);
  assert.ok(s.plan.tasks.filter(t => t.quality).every(t => t.instance === 'solo'));
  assert.equal(events.filter(e => e.type === 'experiment').length, 1);
  const m = JSON.parse(files['metrics.json']);
  assert.equal(m.search.stopCode, 'limit');
  assert.equal(m.objective.achieved, false);
  assert.match(files['answer.md'], /未達/);
  assert.ok(s.report);
  assert.match(s.report.summary, /未達/);
  assert.ok(s.reports.every(c => c.ok));
});

test('失敗したツールの入力や標準エラーを外部に流さず、同じ担当が別案を提出できます', async t => {
  const broken = script('echo private_fake_credential >&2; exit 1');
  const fixed = script('jq -n \'{columns:["結果"],rows:[[49]]}\'');
  const {state: s, chats, events} = await mock(t, [broken, fixed], '7の二乗を計算してください。', {iterations: 2});
  assert.equal(s.status, 'completed');
  const attempts = chats.filter(c => c.task === 'T2');
  assert.equal(attempts.length, 2);
  assert.match(attempts[1].prompt, /execution/);
  assert.doesNotMatch(JSON.stringify([attempts, events]), /private_fake_credential/);
  assert.equal(events.filter(e => e.type === 'tool_error').length, 1);
  assert.ok(events.some(e => e.type === 'tool_result'));
});

test('開発側だけで同じ識別情報をまとめ、別の集団での検証値と分割の改変を検出します', async t => {
  const inputs = pairs();
  const body =
    'id,private_area,group,y\n' +
    Array.from({length: 80}, (_, i) =>
      [i, i % 2 ? 'alpha' : 'beta', 'group' + Math.floor(i / 3), i % 2].join(',')
    ).join('\n');
  inputs[0].data = Buffer.from(body).toString('base64');
  inputs[1].data = Buffer.from('id,private_area,group\n100,alpha,X\n101,beta,Y').toString('base64');
  const predict = script('jq \'[.query[]|if .x0=="alpha" then 1 else 0 end]\' input.json');
  const {state: s, files} = await mock(t, predict, forecast, {attachments: inputs, iterations: 1});
  assert.equal(s.status, 'completed');
  const m = JSON.parse(files['metrics.json']);
  assert.ok(m.groupCheck.groups >= 5 && m.groupCheck.groups <= 27);
  assert.equal(m.groupCheck.count, m.development);
  assert.equal(m.groupCheck.f1, 1);
  const tamper = files['oof.csv'].replace(/,([1-5]),([01])(?=\r?\n)/, ',0,$2');
  assert.notEqual(tamper, files['oof.csv']);
  const original = prepareAttachments(inputs);
  assert.deepEqual(
    verifyTools(s.plan, files, original).filter(c => !c.ok),
    []
  );
  assert.ok(verifyTools(s.plan, {...files, 'oof.csv': tamper}, original).some(c => !c.ok));
});

test('F1 評価の学習中に Manager へ参加検討を依頼し、調査を再送せず依頼か見送り理由を残します', async t => {
  const instruction = 'ToolMakerの参加を検討してください。';
  const decline = '追加の処理は配布済みの評価手順と重複します。';
  for (const approve of [true, false]) {
    const order = {
      name: 'threshold',
      purpose: 'スコアを0.5以上なら1、それ以外なら0に変換します。',
      feedback: '',
      previous: '',
      examples: [
        {input: '0.1', expected: '0'},
        {input: '0.9', expected: '1'}
      ]
    };
    const lead = {technical: '分割を確認します。', user: '未達を明示します。'};
    const {provider, chats, searches} = await fakeProvider(undefined, {
      T1: lead,
      T2: script("jq '[.query[]|0.5]' input.json"),
      T4: {note: '検証の限界を明記します。'},
      maker: {
        name: order.name,
        hypothesis: 'しきい値で判定します。',
        command: "jq 'if . >= 0.5 then 1 else 0 end' input.json"
      },
      check: {verdict: 'approve', note: 'しきい値の境界を確認します。', input: '0.5', expected: '1'}
    });
    const runtime = new Runtime({dir: ':memory:', provider});
    t.after(() => runtime.close());
    const complete = provider.complete.bind(provider);
    let requested = false;
    provider.complete = async call => {
      if (call.task === 'T2' && !requested) {
        requested = true;
        runtime.control(id, 'pause');
      }
      const result = await complete(call);
      if (call.task === 'T1' && call.prompt?.includes(instruction))
        result.text = JSON.stringify({...lead, toolRequest: approve ? order : {decline}});
      return result;
    };
    const id = runtime.start({
      mission: forecast,
      attachments: pairs(),
      strategy: 'hierarchical',
      languageRoles: true,
      iterations: 1,
      budget: 1000000
    });
    const paused = await runtime.wait(id);
    assert.equal(paused.status, 'paused');
    assert.ok(paused.done.includes('T1') && paused.done.includes('R1'));
    runtime.control(id, 'steer', instruction, 'role:Manager');
    runtime.control(id, 'resume');
    const state = await runtime.wait(id);
    const {events} = runtime.read(id);
    assert.equal(state.rev, 2);
    assert.equal(state.status, 'completed', JSON.stringify(events.slice(-4).map(e => e.text)));
    assert.equal(state.reserved, 0);
    assert.equal(searches.length, 1);
    assert.equal(state.searchLimit, paused.searchLimit);
    assert.equal(chats.filter(c => c.task === 'T1').length, 2);
    assert.match(
      expectValue(chats.find(c => c.task === 'T1' && c.prompt.includes(instruction))).prompt,
      /参加検討指示/
    );
    assert.equal(events.filter(e => e.type === 'tool_requested').length, Number(approve));
    assert.equal(events.filter(e => e.type === 'tool_published').length, Number(approve));
    if (approve) {
      assert.ok(state.plan.tasks.find(t => t.id === 'T2')?.deps.includes('V1'));
      assert.ok(chats.some(c => c.task === 'T2' && c.prompt.includes('threshold')));
    } else {
      assert.ok(
        events.some(
          e => e.type === 'join_declined' && e.review?.request.role === 'ToolMaker' && e.review.reason === decline
        )
      );
      assert.ok(!state.plan.tasks.some(t => t.role === 'ToolMaker'));
    }
  }
});
