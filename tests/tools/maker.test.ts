import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import {agentJournal} from '../../src/agents/agent-journal.ts';
import {fleetCheck} from '../../src/cli/fleet-check.ts';
import type {ModelCall, ToolRequest} from '../../src/contracts/index.ts';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {agentActivity} from '../../src/reporting/report-activity.ts';
import {exportSnapshot} from '../../src/reporting/report-files.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {toolIntent} from '../../src/shared/tool-intent.ts';
import {readToolRequest, contractKey} from '../../src/tools/maker/contract.ts';
import {issuedTool, lookupTool} from '../../src/tools/maker/library.ts';
import {instanceGraph, project} from '../../web/fleet/observatory.ts';
import {effortView} from '../../web/fleet/model-details.ts';
import {counter} from '../fixtures/artifact-fixture.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const spec: ToolRequest = {
  name: 'double',
  purpose: '整数の2倍を数値で返します。',
  examples: [
    {input: '1', expected: '2'},
    {input: '3', expected: '6'}
  ]
};
const script = "jq '. * 2' input.json";
const maker = {name: spec.name, hypothesis: '2倍にします。', command: script};
const check = {verdict: 'approve', note: '仕様に一致します。', input: '2', expected: '4'};
const options = {
  mission: '来場者用のカウンターアプリを作成してください。',
  languageRoles: true,
  budget: 2000000,
  iterations: 1
};
const shell = (toolId: string, input = '20', command = '') => ({
  shellCall: {id: 'call_one', arguments: JSON.stringify({toolId, input, command})},
  input: 30,
  output: 14
});
const sharedId = (call: ModelCall) => expectValue(call.prompt?.match(/toolId に ([0-9a-f]{64})/)?.[1]);

async function setup(t: TestContext, overrides: Record<string, object> = {}) {
  const fixture = await fakeProvider(undefined, {T1: {...counter.T1, toolRequest: spec}, maker, check, ...overrides});
  const runtime = new Runtime({
    dir: ':memory:',
    provider: fixture.provider,
    runner: async () => [{name: '保存試験', ok: true}],
    inspectUser: async () => Array.from({length: 5}, (_, i) => ({name: '操作 ' + i, ok: true}))
  });
  t.after(() => runtime.close());
  const calls: ModelCall[] = [];
  const complete = fixture.provider.complete.bind(fixture.provider);
  const run = async (extra: object = {}) => runtime.wait(runtime.start({...options, ...extra}));
  return {...fixture, runtime, calls, complete, run};
}

test('ToolMaker と独立した Verifier が検査し、担当が SDK のシェルで利用します。ソースは成果物や履歴に混ぜません', async t => {
  const {provider, complete, run, runtime, calls, searches} = await setup(t);
  provider.complete = async call => {
    calls.push(call);
    if (call.task === 'T2' && call.shell) return shell(sharedId(call));
    return complete(call);
  };
  const s = await run();
  const {events} = runtime.read(s.id);
  assert.equal(s.status, 'completed');
  assert.equal(s.reserved, 0);
  assert.equal(searches.length, 0);
  const creator = expectValue(calls.find(c => c.task === 'M1'));
  const checker = expectValue(calls.find(c => c.task === 'V1'));
  assert.equal(creator.role, 'ToolMaker');
  assert.equal(checker.role, 'Verifier');
  assert.equal(creator.effort, 'medium');
  assert.equal(checker.effort, 'high');
  assert.notEqual(creator.instance, checker.instance);
  assert.equal(creator.shell, false);
  assert.equal(checker.shell, false);
  assert.doesNotMatch((creator.prompt ?? '') + (checker.prompt ?? ''), /来場者/);
  assert.ok(checker.prompt?.includes(script));
  assert.ok(calls.filter(c => c.task !== 'V1').every(c => !c.prompt?.includes(script)));
  const uses = calls.filter(c => c.task === 'T2');
  assert.equal(uses.length, 2);
  assert.equal(uses[0].instance, uses[1].instance);
  assert.equal(uses[1].shell, false);
  assert.match(uses[1].prompt ?? '', /"result":40/);
  assert.equal(events.filter(e => e.task === 'T2' && e.type === 'usage' && e.purpose === 'generation').length, 2);
  assert.ok(events.every(e => e.reserved >= 0 && e.reserved + e.total <= options.budget));
  assert.equal(
    events.reduce((sum, e) => sum + (e.type === 'usage' ? (e.cost ?? 0) : 0), 0),
    s.cost
  );
  const issued = expectValue(events.find(e => e.type === 'tool_published')?.receipt);
  assert.equal(issued.checks, 3);
  assert.equal(issued.id, sharedId(uses[0]));
  assert.equal(events.find(e => e.type === 'shell_result')?.receipt?.id, issued.id);
  assert.equal(lookupTool(runtime.db, spec)?.program.command, script);
  assert.equal(
    runtime.db.prepare("SELECT feedback FROM tool_history WHERE action='passed' AND actor=?").get(checker.instance!)
      ?.feedback,
    check.note
  );
  assert.ok(!JSON.stringify([runtime.read(s.id), runtime.textFiles(s.id, 1, 1)]).includes(script));
  assert.deepEqual(expectValue(fleetCheck(runtime.db, s.id)).issues, []);
  const journal = agentJournal(runtime.db, expectValue(s.report));
  assert.ok(journal.members.find(m => m.role === 'ToolMaker')?.entries.some(e => e.type === 'tool'));
  assert.ok(journal.members.find(m => m.id === uses[0].instance)?.entries.some(e => e.type === 'tool'));
  assert.equal(
    runtime.db.prepare("SELECT count(*) AS n FROM tool_history WHERE action='used' AND actor=?").get(uses[0].instance!)
      ?.n,
    1
  );
  const ctx = {run: s.id, rev: 1, iteration: 1, task: 'T2', actor: uses[0].instance!};
  assert.throws(() => issuedTool(runtime.db, {...ctx, rev: 2}, issued.id), /配布/);
  assert.throws(() => issuedTool(runtime.db, {...ctx, run: 'elsewhere'}, issued.id), /配布/);
  const frame = project(s.plan, events);
  assert.equal(frame.nodes.toolMaker1.role, 'ToolMaker');
  assert.equal(frame.nodes.toolVerifier1.role, 'Verifier');
  assert.equal(frame.nodes.toolMaker1.artifacts.length, 0);
  assert.ok(
    frame.pipes.some(
      p => p.from === 'lead' && p.to === 'toolMaker1' && p.transfers.some(t => t.summary.includes(spec.name))
    )
  );
  const phases = frame.nodes.ui.calls[0];
  assert.ok(phases.usage && phases.followup?.usage);
  assert.ok(
    phases.usage.seq < phases.followup.generation.seq && phases.followup.generation.seq < phases.followup.usage.seq
  );
  assert.equal(frame.nodes.toolVerifier1.support?.role, 'Verifier');
  assert.ok(frame.pipes.some(p => p.from === 'toolMaker1' && p.to === 'toolVerifier1'));
});

test('Auto と全構成で Router と Verifier が働き、Single ではツール作成の依頼欄も途中参加もありません', async t => {
  for (const strategy of ['auto', ...Object.keys(taxonomy.structures)]) {
    const single = strategy === 'single';
    const {run, runtime, chats, decisions, searches} = await setup(t, single ? {T1: counter.T1} : {});
    const s = await run({strategy, mission: options.mission + '追加の査読は不要です。'});
    assert.equal(s.status, 'completed', strategy);
    assert.equal(s.reserved, 0, strategy);
    assert.equal(decisions.filter(d => d.questions[0].name === 'routing').length, 1, strategy);
    assert.equal(chats.filter(c => c.task === 'VERIFIER').length, 1, strategy);
    const singleResolved = s.plan.resolved === 'single';
    const {events} = runtime.read(s.id);
    if (singleResolved) {
      assert.ok(chats.every(c => !c.schema.properties.toolRequest));
      assert.ok(!s.plan.tasks.some(a => a.join));
    }
    assert.equal(events.filter(e => e.type === 'tool_published').length, Number(!singleResolved), strategy);
    assert.equal(searches.length, 0);
    assert.ok(
      events.every(e => e.total + e.reserved <= options.budget && e.reserved >= 0),
      strategy
    );
  }
});

test('Worker の改善依頼から第2版を作成し、旧版の失敗時には配布せず旧版を維持します', async t => {
  for (const broken of [false, true]) {
    const {provider, complete, run, runtime} = await setup(t);
    const feedback = '負の整数にも対応してください。';
    provider.complete = async call => {
      const reply = await complete(call);
      if (call.task === 'T2') {
        const request = {...spec, previous: sharedId(call), feedback, examples: [{input: '-1', expected: '-2'}]};
        reply.text = JSON.stringify({...counter.T2, toolRequest: request});
      }
      if (call.task === 'M2') {
        assert.match(call.prompt ?? '', /負の整数/);
        reply.text = JSON.stringify({
          ...maker,
          command: broken ? "jq 'if . < 0 then . * 2 else 0 end' input.json" : "jq '. + .' input.json"
        });
      }
      if (call.task === 'V2') reply.text = JSON.stringify({...check, input: '-2', expected: '-4'});
      return reply;
    };
    const s = await run();
    assert.equal(s.status, 'completed');
    assert.equal(s.reserved, 0);
    const v1 = expectValue(s.plan.tasks.find(t => t.id === 'V1')?.receipt);
    const v2 = expectValue(s.plan.tasks.find(t => t.id === 'V2')?.receipt);
    assert.ok(v1.passed);
    assert.equal(v2.passed, !broken);
    assert.equal(v2.version, 2);
    assert.equal(v2.checks, 5);
    const row = runtime.db
      .prepare(
        "SELECT parent,feedback,actor FROM tool_versions JOIN tool_history ON version_id=id WHERE action='improvement'"
      )
      .get();
    assert.equal(row?.parent, v1.id);
    assert.equal(row?.feedback, feedback);
    assert.equal(row?.actor, s.plan.tasks.find(t => t.id === 'T2')?.instance);
    const ctx = {run: s.id, rev: 1, iteration: 1, task: 'T4', actor: 'lead'};
    assert.equal(issuedTool(runtime.db, ctx, v1.id).program.command, script);
    if (broken) assert.throws(() => issuedTool(runtime.db, ctx, v2.id), /配布/);
    else
      assert.ok(s.plan.tasks.filter(t => t.id === 'Q1' || t.role === 'UserReviewer').every(t => t.deps.includes('V2')));
    const {events} = runtime.read(s.id);
    assert.equal(events.filter(e => e.type === 'tool_rejected').length, Number(broken));
    const {cards} = instanceGraph(project(s.plan, events));
    assert.equal(cards.toolMaker1.steps.length, 2);
    assert.equal(cards.toolVerifier1.steps.length, 2);
    assert.equal(Object.values(cards).filter(c => c.role === 'ToolMaker').length, 1);
    assert.deepEqual(expectValue(fleetCheck(runtime.db, s.id)).issues, []);
  }
});

test('同一の依頼はローカルで再検査して再利用し、最後の履歴削除時にソースも削除します', async t => {
  const {run, runtime, chats} = await setup(t);
  const a = await run();
  const b = await run();
  assert.equal(b.status, 'completed');
  assert.equal(b.reserved, 0);
  assert.equal(chats.filter(c => c.task === 'maker').length, 1);
  assert.equal(chats.filter(c => c.task === 'check').length, 1);
  const receipt = expectValue(b.plan.tasks.find(t => t.id === 'V1')?.receipt);
  assert.equal(receipt.id, a.plan.tasks.find(t => t.id === 'V1')?.receipt?.id);
  assert.ok(receipt.reused && receipt.passed);
  const activity = expectValue(exportSnapshot(runtime.db, b.id)?.activity);
  const tool = activity.rows.find(row => row.name.includes('共有ツール'));
  assert.match(expectValue(tool).summary, /再検査.*再利用/);
  const reused = expectValue(activity.rows.find(row => row.name.startsWith('ToolMaker')));
  assert.match(reused.summary, /保存版.*double.*検査担当.*再利用/);
  assert.doesNotMatch(reused.summary, /作成し|input\.json|jq/);
  assert.ok(!runtime.read(b.id).events.some(e => e.type === 'model_call' && ['M1', 'V1'].includes(e.task ?? '')));
  runtime.deleteRuns([a.id]);
  assert.equal(lookupTool(runtime.db, spec)?.receipt.id, receipt.id);
  runtime.db.prepare('UPDATE tool_versions SET source=? WHERE id=?').run('echo invalid', receipt.id);
  assert.throws(() => lookupTool(runtime.db, spec), /保存内容/);
  runtime.deleteRuns([b.id]);
  for (const table of ['tool_versions', 'tool_history', 'tool_drafts']) {
    assert.equal(runtime.db.prepare('SELECT count(*) AS n FROM ' + table).get()?.n, 0);
  }
});

test('Verifier が却下した版、独立例のない版、固定試験に失敗した版は公開も再利用もしません', async t => {
  for (const override of [{verdict: 'reject'}, {input: '1', expected: '2'}, {expected: '9'}]) {
    const {run, runtime} = await setup(t, {check: {...check, ...override}});
    const s = await run();
    assert.equal(s.status, 'completed');
    const {events} = runtime.read(s.id);
    assert.ok(events.some(e => e.type === 'tool_rejected'));
    assert.ok(!events.some(e => e.type === 'tool_published'));
    assert.equal(lookupTool(runtime.db, spec), undefined);
    assert.equal(runtime.db.prepare('SELECT passed FROM tool_versions').get()?.passed, 0);
  }
});

test('精算済みの不正な作成・査読応答は配布せず、主作業を継続します', async t => {
  for (const invalid of ['maker', 'check']) {
    const {run, runtime, chats} = await setup(t, {[invalid]: {malformed: true}});
    const s = await run();
    const {events} = runtime.read(s.id);
    assert.equal(s.status, 'completed');
    assert.equal(s.reserved, 0);
    assert.equal(
      s.cost,
      events.reduce((sum, e) => sum + (e.type === 'usage' ? (e.cost ?? 0) : 0), 0)
    );
    assert.ok(events.some(e => e.type === 'tool_rejected'));
    assert.ok(!events.some(e => e.type === 'tool_published'));
    assert.equal(lookupTool(runtime.db, spec), undefined);
    assert.equal(runtime.db.prepare('SELECT count(*) AS n FROM tool_drafts').get()?.n, 0);
    assert.equal(chats.filter(c => c.task === 'check').length, invalid === 'check' ? 1 : 0);
    const activity = expectValue(exportSnapshot(runtime.db, s.id)?.activity);
    assert.equal(
      activity.rows.some(row => row.name.includes('共有ツール')),
      invalid === 'check'
    );
    assert.doesNotMatch(JSON.stringify(activity), /配布を承認|配布が承認|再利用されました/);
    assert.match(
      expectValue(activity.rows.find(row => row.name.startsWith('ToolMaker'))).summary,
      invalid === 'check' ? /検査で承認されず/ : /候補を作成できませんでした/
    );
    assert.doesNotMatch(expectValue(chats.find(c => c.task === 'T2')).prompt, /toolId に [0-9a-f]{64}/);
  }
});

test('ツール作成の料金が未確定なら再送せず、後続の有料作業を停止します', async t => {
  const {run, runtime, provider, complete} = await setup(t);
  provider.complete = async call => {
    if (call.task === 'M1') throw Error('lost');
    return complete(call);
  };
  const s = await run();
  const {events} = runtime.read(s.id);
  assert.equal(s.status, 'failed');
  assert.ok(s.reserved > 0);
  assert.equal(events.filter(e => e.type === 'model_call' && e.task === 'M1' && e.purpose === 'generation').length, 1);
  assert.ok(!events.some(e => e.type === 'model_call' && (e.task === 'V1' || e.task === 'T2')));
  assert.equal(lookupTool(runtime.db, spec), undefined);
});

test('依頼は機密やURLを含めず、異なる入力例か検査した旧版への改善案を必要とします', () => {
  assert.equal(contractKey(spec), contractKey({...spec, examples: spec.examples.toReversed()}));
  for (const value of [
    {...spec, name: '../path'},
    {...spec, examples: spec.examples.slice(0, 1)},
    {...spec, feedback: '匿名の依頼'},
    {...spec, previous: 'a'.repeat(64)},
    {...spec, purpose: 'https://example.com'},
    {...spec, source: script},
    {...spec, examples: [spec.examples[0], spec.examples[0]]}
  ])
    assert.equal(readToolRequest(value), undefined);
  assert.ok(
    readToolRequest({
      ...spec,
      previous: 'a'.repeat(64),
      feedback: '追加例に合わせます。',
      examples: spec.examples.slice(0, 1)
    })
  );
});
test('Worker の個別処理は Manager が審査し、承認した依頼だけを ToolMaker に渡します', async t => {
  const {run, provider, calls, complete, runtime} = await setup(t, {
    T1: counter.T1,
    T2: {...counter.T2, toolRequest: spec}
  });
  provider.complete = async call => {
    calls.push(call);
    if (call.task === 'T4' && call.shell) return shell(sharedId(call));
    return complete(call);
  };
  const s = await run();
  const {events} = runtime.read(s.id);
  assert.equal(s.status, 'completed');
  const proposal = expectValue(events.find(e => e.type === 'tool_proposed'));
  const authorization = expectValue(
    events.find(e => e.type === 'usage' && e.task === 'TOOLREVIEW' && e.purpose === 'generation')
  );
  const order = expectValue(events.find(e => e.type === 'tool_requested'));
  const makerCall = expectValue(events.find(e => e.type === 'model_call' && e.task === 'M1'));
  assert.equal(proposal.role, 'Worker');
  assert.equal(proposal.target, 'Manager');
  assert.equal(authorization.role, 'Manager');
  assert.equal(authorization.instance, 'lead');
  assert.equal(order.role, 'Manager');
  assert.equal(order.target, 'ToolMaker');
  assert.ok(proposal.seq < authorization.seq && authorization.seq < order.seq && order.seq < makerCall.seq);
  const manager = expectValue(calls.find(c => c.task === 'TOOLREVIEW' && c.purpose === 'generation'));
  assert.equal(manager.role, 'Manager');
  const review = expectValue(
    events.find(e => e.type === 'model_call' && e.task === 'TOOLREVIEW' && e.purpose === 'generation')
  );
  for (const [event, status] of [
    [review, '審査中'],
    [authorization, '審査済み']
  ] as const) {
    const frame = project(s.plan, events.slice(0, event.seq));
    const card = instanceGraph(frame, {node: 'lead', pinned: true}).cards.lead;
    const {current, state} = effortView(card);
    assert.equal(state, status);
    assert.equal(current.model, manager.model);
    assert.equal(current.effort, manager.effort);
    assert.equal(card.calls.at(-1)?.generation?.task, 'TOOLREVIEW');
  }
  assert.match(manager.prompt ?? '', /来場者/);
  assert.match(manager.prompt ?? '', /double/);
  assert.doesNotMatch(manager.prompt ?? '', /localStorage|<!doctype|jq '/);
  const makerTask = expectValue(s.plan.tasks.find(a => a.id === 'M1'));
  assert.deepEqual(makerTask.deps, ['T1']);
  assert.deepEqual(makerTask.join?.from, ['T2']);
  assert.equal(makerTask.join?.via, 'lead');
  const admission = expectValue(events.find(e => e.type === 'role_joined' && e.task === 'M1')?.review);
  assert.ok(admission.work?.some(row => row.task === 'TOOLREVIEW' && row.instance === 'lead' && row.ceiling > 0));
  assert.equal(
    admission.required,
    admission.work?.reduce((n, row) => n + row.ceiling, 0)
  );
  assert.ok(events.some(e => e.type === 'shell_result' && e.task === 'T4' && e.receipt?.passed));
  assert.equal(s.reserved, 0);
  assert.ok(events.every(e => e.total + e.reserved <= options.budget));
  const frame = project(s.plan, events);
  assert.ok(
    frame.pipes.some(p => p.from === 'ui' && p.to === 'lead' && p.transfers.some(m => m.e.type === 'tool_proposed'))
  );
  assert.ok(frame.pipes.some(p => p.from === 'lead' && p.to === 'toolMaker1'));
  assert.ok(!frame.pipes.some(p => p.from === 'ui' && p.to === 'toolMaker1'));
  assert.deepEqual(expectValue(fleetCheck(runtime.db, s.id)).issues, []);
});

test('同一の申請を集約し、Manager の却下や不正応答で ToolMaker と独立検査を呼び出しません', async t => {
  for (const response of [
    {approve: false, note: '後続の処理に使いません。'},
    {approve: true, note: '', command: 'forbidden'}
  ]) {
    const {run, runtime, chats} = await setup(t, {
      T1: counter.T1,
      T2: {...counter.T2, toolRequest: spec},
      T3: {...counter.T3, toolRequest: spec},
      TOOLREVIEW: response
    });
    const s = await run();
    const {events} = runtime.read(s.id);
    assert.equal(s.status, 'completed');
    assert.equal(s.reserved, 0);
    assert.equal(chats.filter(c => c.task === 'TOOLREVIEW').length, 1);
    assert.equal(events.filter(e => e.type === 'tool_proposed').length, 2);
    assert.equal(events.filter(e => e.type === 'tool_declined').length, 1);
    assert.ok(!events.some(e => ['tool_requested', 'tool_staged', 'tool_published'].includes(e.type)));
    assert.ok(!s.plan.tasks.some(t => t.join?.toolRequest));
    assert.ok(!chats.some(c => ['maker', 'check'].includes(c.task)));
    assert.equal(lookupTool(runtime.db, spec), undefined);
  }
});

test('Manager の審査額を精算できない場合は作成前に止め、同じ審査を再送しません', async t => {
  const {run, provider, complete, runtime} = await setup(t, {T1: counter.T1, T3: {...counter.T3, toolRequest: spec}});
  provider.complete = call => {
    if (call.task === 'TOOLREVIEW') throw Error('lost');
    return complete(call);
  };
  const s = await run();
  const {events} = runtime.read(s.id);
  assert.equal(s.status, 'blocked');
  assert.ok(s.reserved > 0 && s.cost + s.reserved <= options.budget);
  assert.equal(
    events.filter(e => e.type === 'model_call' && e.task === 'TOOLREVIEW' && e.purpose === 'generation').length,
    1
  );
  assert.equal(events.filter(e => e.type === 'tool_requested' || e.task === 'M1').length, 0);
});
test('集計では Manager の発注と独立検査を経たツールを実データと再検証に使い、ソースは台帳だけに保存します', async t => {
  const pair = (values: number[]) => ({
    input: JSON.stringify({
      instruction: '合計',
      tables: [{columns: ['数'], rows: values.map(n => [String(n)])}],
      texts: []
    }),
    expected: JSON.stringify({columns: ['合計'], rows: [[values.reduce((a, b) => a + b, 0)]]})
  });
  const order = {
    name: 'sum_first_column',
    purpose: 'tables の先頭の表の1列目を合計し、1行1列の表を返します。',
    examples: [pair([1, 2]), pair([5])]
  };
  const source = 'jq \'{columns:["合計"],rows:[[(.tables[0].rows | map(.[0] | tonumber) | add)]]}\' input.json';
  const {run, provider, complete, runtime, chats} = await setup(t, {
    T1: {technical: '列の型を確認します。', user: '行数を確認します。', toolRequest: order},
    T4: {note: '入力との対応を確認します。'},
    maker: {name: order.name, hypothesis: '列を合計します。', command: source},
    check: {verdict: 'approve', note: 'すべての行を使用します。', ...pair([11, -4])}
  });
  provider.complete = async call => {
    const result = await complete(call);
    if (call.task === 'T2')
      result.text = JSON.stringify({name: '', hypothesis: '', command: '', toolId: sharedId(call), toolRequest: null});
    return result;
  };
  const s = await run({
    mission: '添付CSVの数値の合計を計算してください。',
    strategy: 'hierarchical',
    attachments: [{name: 'list.csv', data: Buffer.from('数\n73\n125\n').toString('base64')}]
  });
  const events = runtime.read(s.id).events;
  assert.equal(
    s.status,
    'completed',
    JSON.stringify(
      events.filter(e => e.type.includes('tool') || e.type.includes('join') || e.type === 'error').map(e => e.text)
    )
  );
  assert.equal(s.reserved, 0);
  const grant = expectValue(s.plan.tasks.find(t => t.id === 'V1')?.receipt);
  assert.ok(grant.passed);
  const files = runtime.textFiles(s.id, 1, s.iteration);
  assert.match(files['result.csv'], /198/);
  assert.equal(JSON.parse(files['tool.json']).toolId, grant.id);
  assert.ok(!('command' in JSON.parse(files['tool.json'])));
  assert.ok(!JSON.stringify({files, events}).includes('tonumber'));
  assert.ok(chats.every(c => !c.prompt.includes('125')));
  assert.ok(expectValue(chats.find(c => c.task === 'T2')).schema.properties.toolId);
  assert.ok(chats.filter(c => c.task === 'T1' || c.task === 'T2').every(c => c.schema.properties.toolRequest));
  assert.ok(s.reports.some(c => c.ok && c.name.includes('再実行')));
  assert.equal(
    runtime.db.prepare("SELECT count(*) n FROM tool_history WHERE action='used' AND version_id=?").get(grant.id)?.n,
    1
  );
});

test('途中参加指示と検討依頼を区別し、役割への質問や拒否を発注に変えません', () => {
  assert.equal(toolIntent('ToolMakerも参加させて'), 'request');
  assert.equal(toolIntent('ToolMakerの参加を検討してください。'), 'consider');
  assert.equal(toolIntent('Please add Tool Maker.'), 'request');
  assert.equal(toolIntent('ToolMakerはもう参加していますか？'), undefined);
  assert.equal(toolIntent('ToolMaker を使わないでください。'), 'disable');
  assert.equal(toolIntent('ToolMaker を追加してください。やはり ToolMaker は不要です。'), 'disable');
  assert.equal(
    readToolRequest({...spec, examples: [{input: '"\\u0068ttps://example.com"', expected: '2'}, spec.examples[1]]}),
    undefined
  );
});

test('Single と途中参加禁止とツール無効の実行では発注指示を受理せず、その理由を返します', async t => {
  const {runtime} = await setup(t, {T1: counter.T1});
  for (const [config, reason] of [
    [{strategy: 'single'}, /Single/],
    [{strategy: 'hierarchical', allowJoins: false}, /途中参加が無効/],
    [{strategy: 'hierarchical', agentTools: false}, /共有ツールの作成が無効/]
  ] as const) {
    const id = runtime.start({...options, ...config});
    runtime.control(id, 'pause');
    assert.equal((await runtime.wait(id)).status, 'paused');
    assert.throws(() => runtime.control(id, 'steer', 'ToolMakerも参加させて', 'fleet'), reason);
    assert.equal(runtime.read(id).state.pending.length, 0);
    runtime.control(id, 'cancel');
  }
});

test('Manager の発注が空なら監査付きで再試行し、反復を禁止した場合も見送り理由を残します', async t => {
  for (const iterations of [1, 2]) {
    const {runtime, provider, complete, chats} = await setup(t, {T1: counter.T1});
    provider.complete = async req => {
      const result = await complete(req);
      if (req.task === 'T1' && chats.filter(c => c.task === 'T1').length === 2)
        result.text = JSON.stringify({...counter.T1, toolRequest: spec});
      return result;
    };
    const id = runtime.start({...options, strategy: 'hierarchical', iterations});
    runtime.control(id, 'pause');
    await runtime.wait(id);
    runtime.control(id, 'steer', 'ToolMakerも参加させて', 'lead');
    runtime.control(id, 'resume');
    const state = await runtime.wait(id);
    const {events} = runtime.read(id);
    assert.equal(state.status, 'completed', JSON.stringify(events.slice(-6).map(e => e.text)));
    assert.equal(state.reserved, 0);
    assert.equal(chats.filter(c => c.task === 'T1').length, iterations);
    assert.ok(events.every(e => e.total + e.reserved <= options.budget));
    if (iterations === 1) {
      assert.ok(
        events.some(
          e => e.type === 'join_declined' && e.review?.request.role === 'ToolMaker' && e.review.reason?.includes('仕様')
        )
      );
      assert.ok(!events.some(e => e.type === 'tool_requested'));
    } else {
      assert.ok(events.some(e => e.type === 'invalid' && e.text.includes('toolRequest')));
      assert.ok(events.some(e => e.type === 'tool_published'));
    }
  }
});

test('配布後に別の個体に指示した場合も、旧版の権限は引き継がず新しい版で再検査します', async t => {
  const {runtime, provider, complete, chats} = await setup(t);
  let paused = false;
  provider.complete = async req => {
    if (req.task === 'T2' && !paused) {
      paused = true;
      runtime.control(id, 'pause');
    }
    return complete(req);
  };
  const id = runtime.start({...options, strategy: 'hierarchical'});
  const first = await runtime.wait(id);
  assert.equal(first.status, 'paused');
  assert.ok(first.done.includes('V1'));
  runtime.control(id, 'steer', '表示の見やすさを点検してください。', 'author');
  runtime.control(id, 'resume');
  const state = await runtime.wait(id);
  const {events} = runtime.read(id);
  assert.equal(state.status, 'completed', JSON.stringify(events.slice(-6).map(e => e.text)));
  assert.equal(state.reserved, 0);
  assert.equal(chats.filter(c => c.task === 'T1').length, 1);
  assert.equal(chats.filter(c => c.task === 'maker').length, 1);
  assert.equal(events.filter(e => e.type === 'tool_published').length, 2);
  assert.ok(state.plan.tasks.find(t => t.id === 'V1')?.receipt?.reused);
  for (const task of state.plan.tasks) assert.ok(task.deps.every(dep => state.plan.tasks.some(t => t.id === dep)));
});
test('ツール名と承認済みの用途は依頼ごとに書き分け、実装、入出力例、権限を転記しません', async t => {
  const reports = [];
  for (const extra of [false, true]) {
    const request = extra
      ? {
          name: 'increment',
          purpose: '整数に一を加えます。',
          examples: [
            {input: '2', expected: '3'},
            {input: '4', expected: '5'}
          ]
        }
      : spec;
    const {run, runtime, chats} = await setup(
      t,
      extra
        ? {
            T1: {...counter.T1, toolRequest: request},
            maker: {name: request.name, hypothesis: '一を加えます。', command: "jq '. + 1' input.json"},
            check: {...check, input: '6', expected: '7'}
          }
        : {}
    );
    const s = await run();
    assert.equal(s.status, 'completed');
    const calls = chats.length;
    const rows = expectValue(exportSnapshot(runtime.db, s.id)?.activity).rows;
    const author = expectValue(rows.find(r => r.name.startsWith('ToolMaker')));
    assert.ok(author.summary.includes('「' + request.name + '」'));
    assert.ok(author.summary.includes(request.purpose.slice(0, -1)));
    assert.match(author.summary, /作成し、独立検査に渡しました.*配布が承認/);
    assert.match(expectValue(rows.find(r => r.name.includes('共有ツール'))).summary, /3件の入出力例.*配布を承認/);
    assert.match(expectValue(rows.find(r => r.summary.includes('HTMLファイル'))).summary, /来場者数.*最終版に採用/);
    assert.match(expectValue(rows.find(r => r.summary.includes('試験手順'))).summary, /再読み込み/);
    const {events} = runtime.read(s.id);
    const approved = expectValue(events.find(e => e.type === 'finish' && e.receipt));
    assert.equal(approved.receipt?.passed, true);
    assert.equal(approved.receipt?.checks, 3);
    assert.equal(author.sources.at(-1), approved.seq);
    const report = expectValue(s.report);
    const offered = expectValue(events.find(e => e.type === 'tool_proposed'));
    const proposal = agentActivity({...report, status: 'paused', seq: offered.seq}, events, taxonomy, runtime.db);
    assert.ok(!proposal?.rows.some(row => row.name.startsWith('ToolMaker')));
    const staged = expectValue(
      agentActivity({...report, status: 'paused', seq: author.sources[0]}, events, taxonomy, runtime.db)
    );
    const earlier = expectValue(staged.rows.find(row => row.name.startsWith('ToolMaker')));
    assert.doesNotMatch(earlier.summary, /配布が承認|再利用|合格|整数/);
    assert.match(earlier.summary, /独立検査に渡しました/);
    reports.push(author.summary);
    assert.doesNotMatch(JSON.stringify(rows), /jq|input\.json|expected|toolId|[a-f0-9]{64}/);
    assert.equal(chats.length, calls);
  }
  assert.notEqual(reports[0], reports[1]);
  assert.doesNotMatch(reports[0], /一を加え/);
  assert.doesNotMatch(reports[1], /2倍/);
});
