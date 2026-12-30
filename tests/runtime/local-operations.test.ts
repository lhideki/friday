import assert from 'node:assert/strict';
import test from 'node:test';
import {estimateWithLanguage} from '../../src/agents/strategy-advice.ts';
import {parseCommand} from '../../src/cli/options.ts';
import {trialConditions} from '../../src/cli/compare.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import type {LocalGrant} from '../../src/runtime/local-operations.ts';
import {missionInput} from '../../src/server/input.ts';
import type {OperationProof, Outcome} from '../../src/tools/operations/contract.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const mission = 'In a local workspace, ensure the selected record is active and verify the result.';
const sections = [{heading: 'Result', body: 'Updated'}],
  title = 'Local record',
  summary = 'Result of the check';
const replies = {
  T1: {title, summary, points: ['Check the authorized record.'], criteria: ['Verify the effect.']},
  T2: {sections},
  T3: {points: ['Inspect the result independently.']},
  T4: {title, summary, sections}
};
const change = {name: 'update', argumentsJson: '{"id":7,"active":true}'};
const probe = {name: 'read', argumentsJson: '{"id":7}'};

function example(outcome: Outcome, discloseReads = true) {
  const local = {role: '', opens: 0, changes: 0, reads: 0, active: outcome === 'already'};
  let entry: OperationProof | undefined;
  const grant: LocalGrant = {
    mission,
    discloseReads,
    open: ({role}) => {
      local.opens++;
      local.role = role;
      return {
        tools: [
          {name: 'read', kind: 'read'},
          {name: 'update', kind: 'change'}
        ],
        limits: {turns: 5, calls: outcome === 'infeasible' ? 2 : 8, changes: 1},
        plan: {reads: 0, changes: 1, required: ['update']},
        choose: async ctx => (ctx.turns === 1 ? {kind: 'next', actions: [change]} : {kind: 'ready'}),
        writer: {
          principal: 'PRINCIPAL_PRIVATE',
          approve: action =>
            action.argumentsJson === '{"active":true,"id":7}'
              ? {
                  target: 'TARGET_PRIVATE',
                  mode: 'ensure',
                  read: probe,
                  matches: data => JSON.parse(data).active
                }
              : undefined,
          lookup: () => entry
        },
        invoke: async (action, _, ticket) => {
          if (ticket) {
            local.changes++;
            local.active = outcome !== 'different';
            entry = {
              ticket,
              actor: outcome === 'unattributed' ? 'scheduled' : 'PRINCIPAL_PRIVATE',
              target: 'TARGET_PRIVATE',
              action,
              at: performance.now(),
              committed: true
            };
            return {ok: true, truncated: false, data: 'ACK_PRIVATE'};
          }
          local.reads++;
          if (outcome === 'unknown' && local.changes) return {ok: false};
          return {ok: true, truncated: false, data: JSON.stringify({active: local.active, source: 'APP_OBSERVATION'})};
        }
      };
    }
  };
  return {local, grant};
}

for (const strategy of ['single', 'hierarchical']) {
  test(strategy + ' で完了を主張する模擬回答から独立して変更を検査します', async t => {
    for (const outcome of ['confirmed', 'different', 'unattributed', 'unknown', 'already', 'infeasible'] as const) {
      await t.test(outcome, async () => {
        const cli = parseCommand([
          'mission',
          '--strategy=' + strategy,
          '--budget=1.00',
          '--seconds=210',
          '--',
          mission
        ]);
        const opts = missionInput.parse({
          mission: cli.mission,
          strategy: cli.strategy,
          allowJoins: cli.allowJoins,
          mode: 'fleet',
          fault: false,
          budget: cli.budget,
          seconds: cli.seconds,
          live: true,
          compare: true
        });
        const {local, grant} = example(outcome);
        const {provider, chats} = await fakeProvider(undefined, replies);
        const r = new Runtime({dir: ':memory:', provider, recover: false});
        try {
          const p = await estimateWithLanguage(r, opts);
          const options = {
            ...opts,
            confirm: true,
            compare: false,
            draftId: p.draftId,
            estimateId: p.estimateId,
            budgetMode: 'manual'
          };
          const id = r.startLocal(options, grant);
          const state = await r.wait(id);
          const snap = r.read(id);
          const conditions = trialConditions(snap);
          assert.equal(conditions.strategy, strategy);
          assert.equal(conditions.recipe.requestedStrategy, strategy);
          const ok = outcome === 'confirmed' || outcome === 'already';
          assert.equal(state.localOperations?.receipt?.outcome, outcome);
          assert.equal(state.status, ok ? 'completed' : 'failed');
          assert.equal(state.reserved, 0);
          assert.equal(local.opens, 1);
          assert.equal(local.changes, Number(outcome !== 'already' && outcome !== 'infeasible'));
          assert.equal(local.role, strategy === 'single' ? 'Generalist' : 'Worker');
          assert.equal(local.reads, outcome === 'infeasible' ? 0 : outcome === 'already' ? 1 : 2);
          assert.equal(snap.events.filter(e => e.type === 'local_operations').length, 1);
          assert.equal(state.reports.filter(c => c.name.startsWith('ローカル操作') && c.ok === ok).length, 1);
          assert.ok(state.reports.filter(c => !c.name.startsWith('ローカル操作')).every(c => c.ok));
          if (!ok) assert.equal(state.observation?.stop, 'operations');
          assert.doesNotMatch(JSON.stringify(snap), /PRINCIPAL_PRIVATE|TARGET_PRIVATE|ACK_PRIVATE|APP_OBSERVATION/);
          assert.doesNotMatch(JSON.stringify(chats), /PRINCIPAL_PRIVATE|TARGET_PRIVATE|ACK_PRIVATE/);
          assert.equal(
            chats.some(c => c.prompt.includes('APP_OBSERVATION')),
            outcome !== 'infeasible'
          );
          assert.ok(chats.filter(c => c.prompt.includes('APP_OBSERVATION')).every(c => c.task === 'T2'));
          assert.ok(chats.some(c => c.task === 'T4' && c.prompt.includes('ローカル操作の検査結果')));
        } finally {
          r.close();
        }
      });
    }
  });
}

test('実行の許可を HTTP 入力から受け付けず、別の命題や再度の開始にも使えません', async t => {
  const {grant, local} = example('confirmed');
  const {provider} = await fakeProvider(undefined, replies);
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const input = {mission, strategy: 'single', budget: 1500000, agentTools: true, languageRoles: true};
  const parsed = missionInput.parse({...input, grant, localOperations: {outcome: 'confirmed'}});
  assert.ok(!('grant' in parsed) && !('localOperations' in parsed));
  assert.throws(() => r.startLocal({...input, mission: 'Another request'}, grant));
  assert.throws(() => r.startLocal({...input, agentTools: false}, grant));
  r.liveTrace = true;
  assert.throws(() => r.startLocal(input, grant));
  r.liveTrace = false;
  assert.equal(local.opens, 0);
  const id = r.startLocal(input, grant);
  assert.throws(() => r.control(id, 'pause'));
  assert.throws(() => r.control(id, 'steer', 'Different target'));
  assert.throws(() => r.startLocal(input, grant));
  assert.equal((await r.wait(id)).status, 'completed');
  assert.equal(local.changes, 1);
});
test('明示の許可がない読取内容は担当にも渡さず集計結果だけを伝えます', async t => {
  const {grant} = example('confirmed', false);
  const {provider, chats} = await fakeProvider(undefined, replies);
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const state = await r.wait(
    r.startLocal({mission, strategy: 'single', languageRoles: true, agentTools: true, budget: 1500000}, grant)
  );
  assert.equal(state.status, 'completed');
  assert.ok(chats.some(c => c.task === 'T2' && c.prompt.includes('ローカル操作の検査結果')));
  assert.doesNotMatch(JSON.stringify(chats), /APP_OBSERVATION/);
});
test('中止された実行の操作を送らず、別実行に引き継ぎません', async t => {
  const {grant, local} = example('confirmed');
  const r = new Runtime({dir: ':memory:', pace: 10});
  t.after(() => r.close());
  const options = {mission, strategy: 'single', fault: false};
  const id = r.startLocal(options, grant);
  r.control(id, 'cancel');
  const stopped = await r.wait(id);
  assert.equal(stopped.status, 'cancelled');
  assert.equal(local.opens, 0);
  assert.equal((await r.wait(r.start(options))).localOperations, undefined);
});

test('実行後の回答形式を再試行しても同じ変更を送りません', async t => {
  const {grant, local} = example('confirmed');
  const {provider} = await fakeProvider(undefined, replies);
  const complete = provider.complete!.bind(provider);
  let drafts = 0;
  provider.complete = async call => {
    const result = await complete(call);
    if (call.task === 'T2' && ++drafts === 1) return {...result, text: '{}'};
    return result;
  };
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const state = await r.wait(
    r.startLocal(
      {
        mission,
        strategy: 'single',
        languageRoles: true,
        agentTools: true,
        budget: 1500000,
        autoIterations: true,
        iterations: null
      },
      grant
    )
  );
  assert.ok(drafts >= 2);
  assert.equal(state.status, 'completed');
  assert.equal(local.opens, 1);
  assert.equal(local.changes, 1);
  assert.equal(state.reserved, 0);
});
test('依頼の中止が確認の前に届くと完了扱いせず、モデルの未送信枠を解放します', async t => {
  const {grant, local} = example('confirmed');
  const {provider} = await fakeProvider(undefined, replies);
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const open = grant.open;
  grant.open = assignment => {
    const program = open(assignment);
    const invoke = program.invoke;
    program.invoke = async (...args) => {
      const result = await invoke(...args);
      if (args[2]) r.control(id, 'cancel');
      return result;
    };
    return program;
  };
  const id = r.startLocal({mission, strategy: 'single', languageRoles: true, agentTools: true, budget: 1500000}, grant);
  const state = await r.wait(id);
  assert.equal(state.status, 'cancelled');
  assert.equal(state.reserved, 0);
  assert.equal(state.localOperations?.receipt, undefined);
  assert.equal(local.changes, 1);
  assert.equal(local.reads, 1);
});
test('ホストが中断したときは理由に含まれる機密を履歴に残しません', async t => {
  const {grant} = example('confirmed');
  grant.open = () => {
    throw Error('LOCAL_PRIVATE_ERROR');
  };
  const r = new Runtime({dir: ':memory:'});
  t.after(() => r.close());
  const id = r.startLocal({mission, strategy: 'single', fault: false}, grant);
  assert.equal((await r.wait(id)).status, 'failed');
  assert.doesNotMatch(JSON.stringify(r.read(id)), /LOCAL_PRIVATE_ERROR/);
});

test('文書作成でも依頼された操作が未確認なら完了にしません', async t => {
  const mission = '指定した記録を有効にし、確認結果を報告書にまとめてください。';
  const {provider} = await fakeProvider(undefined, replies);
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  for (const strategy of ['single', 'hierarchical']) {
    const {grant, local} = example('different');
    const options = {mission, strategy, languageRoles: true, agentTools: true, budget: 1500000};
    assert.equal(r.preview(options).delivery.kind, 'document');
    const state = await r.wait(r.startLocal(options, {...grant, mission}));
    assert.equal(state.localOperations?.receipt?.outcome, 'different');
    assert.equal(local.changes, 1);
    assert.equal(state.status, 'failed');
  }
});

for (const strategy of ['single', 'hierarchical']) {
  test(strategy + ' で複数ページの読取を渡し、取得時の欠落と引き渡しの省略を分けます', async t => {
    const mission = 'それぞれの点検区画について、照合番号を調べてください。';
    const pages = ['北', '東', '西'].map(
      (name, i) => '以前の記録📝'.repeat(330) + '照合番号「' + name + (501 + i) + '」' + '追記'.repeat(1050)
    );
    const {provider, chats} = await fakeProvider(undefined, replies);
    const runtime = new Runtime({dir: ':memory:', provider});
    t.after(() => runtime.close());
    const id = runtime.startLocal(
      {mission, strategy, languageRoles: true, agentTools: true, budget: 1500000},
      {
        mission,
        discloseReads: true,
        open: () => ({
          tools: [{name: 'read', kind: 'read'}],
          limits: {calls: 6, changes: 0, turns: 3},
          plan: {reads: 3, changes: 0, required: ['read']},
          choose: async ({turns}) =>
            turns === 3
              ? {kind: 'ready'}
              : {
                  kind: 'next',
                  actions: [0, 1, 2].map(i => ({
                    name: 'read',
                    argumentsJson: JSON.stringify({page: (turns - 1) * 3 + i, tag: 'HIDDEN_ARG'})
                  }))
                },
          invoke: async ({argumentsJson}) => {
            const {page} = JSON.parse(argumentsJson);
            if (page === 4) return {ok: false};
            return {ok: true, data: pages[page] ?? (page === 3 ? 'HIDDEN_FRAGMENT' : '   '), truncated: page === 3};
          }
        })
      }
    );
    const state = await runtime.wait(id);
    assert.equal(state.status, 'completed');
    assert.equal(state.localOperations?.receipt?.reads, 3);
    const text = chats.find(x => x.task === 'T2')!.prompt;
    const line = text.split('\n').find(x => x.startsWith('{') && x.includes('"entries"'))!;
    assert.ok(line);
    const handoff = JSON.parse(line);
    assert.equal(handoff.entries.length, 3);
    assert.equal(handoff.omitted, true);
    assert.deepEqual(handoff.unavailable, {truncated: 1, failed: 1, empty: 1});
    assert.deepEqual(
      handoff.entries.map((x: {index: number}) => x.index),
      [1, 2, 3]
    );
    for (const [i, part] of handoff.entries.entries()) {
      assert.equal(part.length, Array.from(pages[i]).length);
      assert.equal(part.data, Array.from(pages[i]).slice(part.start, part.end).join(''));
      assert.equal(part.excerpt, true);
      assert.match(part.data, /照合番号「[北東西]50[1-3]」/);
    }
    assert.doesNotMatch(JSON.stringify(chats), /HIDDEN_ARG|HIDDEN_FRAGMENT/);
    assert.ok(chats.filter(c => c.prompt.includes('以前の記録')).every(c => c.task === 'T2'));
    assert.doesNotMatch(JSON.stringify(runtime.read(id)), /以前の記録|HIDDEN_ARG|HIDDEN_FRAGMENT/);
  });
}

for (const strategy of ['single', 'hierarchical']) {
  test(strategy + ' で長い日本語の別々のページを照合し、選択した箇所を最終回答に使えます', async t => {
    const mission = '二つの記録にある新しい表示を順に教えてください。';
    const pages = ['水色', '藤色'].map(
      value => '記録🗂️'.repeat(1700) + '改訂後【' + value + '】' + '記録'.repeat(1800)
    );
    const {provider, chats} = await fakeProvider(undefined, replies);
    const complete = provider.complete!.bind(provider);
    provider.complete = async call => {
      const response = await complete(call);
      if (call.task !== 'T2' && call.task !== 'T4') return response;
      // The mock can only copy the visible fields from the current request.
      const values = Array.from((call.prompt ?? '').matchAll(/【([^】]+)】/gu), m => m[1]);
      const body = values.length === 2 ? '【' + values.join('】【') + '】' : '不足';
      const sections = [{heading: '表示', body}];
      return {
        ...response,
        text: JSON.stringify(call.task === 'T2' ? {sections} : {title, summary, lead: 'answer', sections})
      };
    };
    const r = new Runtime({dir: ':memory:', provider});
    t.after(() => r.close());
    const id = r.startLocal(
      {mission, strategy, languageRoles: true, agentTools: true, budget: 1500000},
      {
        mission,
        discloseReads: true,
        open: () => ({
          tools: [{name: 'read', kind: 'read'}],
          limits: {calls: 2, turns: 2, changes: 0},
          plan: {reads: 2, changes: 0, required: ['read']},
          choose: async ({turns}) =>
            turns === 1
              ? {kind: 'next', actions: pages.map((_, i) => ({name: 'read', argumentsJson: JSON.stringify({i})}))}
              : {kind: 'ready', focus: pages.map((_, i) => ({index: i + 1, find: '改訂後', from: 0}))},
          invoke: async ({argumentsJson}) => ({ok: true, truncated: false, data: pages[JSON.parse(argumentsJson).i]})
        })
      }
    );
    const state = await r.wait(id);
    assert.equal(state.status, 'completed');
    assert.equal(state.localOperations?.receipt?.calls, 2);
    const answer = JSON.parse(r.textFiles(id, state.rev, state.iteration)['answer.json']);
    assert.equal(answer.finalAnswer, '【水色】【藤色】');
    assert.ok(chats.filter(c => c.prompt.includes('改訂後')).every(c => c.task === 'T2'));
    assert.doesNotMatch(JSON.stringify(r.read(id)), /改訂後|記録🗂️/);
  });
}

test('操作失敗の報告を残り枠、読取元の欠落、実行後の未確認に分け、判断担当と監査記録で一致させます', async t => {
  for (const kind of ['infeasible', 'partial', 'unknown', 'unattributed', 'different'] as const) {
    const {provider, chats} = await fakeProvider(undefined, replies);
    const runtime = new Runtime({dir: ':memory:', provider});
    t.after(() => runtime.close());
    const {grant, local} = example(kind === 'partial' ? 'confirmed' : kind);
    if (kind === 'partial') {
      const open = grant.open;
      grant.open = job => ({
        ...open(job),
        invoke: async () => ({ok: true, data: 'PRIVATE_PART', truncated: true})
      });
    }
    const id = runtime.startLocal(
      {mission, strategy: 'single', languageRoles: true, agentTools: true, budget: 1500000},
      grant
    );
    const s = await runtime.wait(id);
    const check = s.reports.find(c => c.name.startsWith('ローカル操作'));
    assert.equal(s.status, 'failed');
    assert.ok(check && !check.ok);
    assert.equal(s.observation?.stop, 'operations');
    assert.ok(s.observation?.text.includes(check.name));
    const sentence = check.name.split('　').at(-1)!;
    assert.ok(chats.some(c => c.task === 'T4' && c.prompt.includes(sentence)));
    if (kind === 'infeasible') {
      assert.match(sentence, /操作枠.*必要 3.*残り 2/);
      assert.ok(s.localOperations?.receipt);
      s.localOperations.receipt.shortfall = {kind: 'tool'};
      assert.deepEqual(runtime.state(id).localOperations?.receipt?.shortfall, {
        kind: 'calls',
        required: 3,
        available: 2
      });
    } else if (kind === 'partial') {
      assert.match(sentence, /変更前.*途中切れ 1/);
      assert.equal(local.changes, 0);
    } else {
      assert.equal(local.changes, 1);
      assert.match(sentence, /変更の試行 1.*照合済み 0/);
      assert.match(sentence, /再送/);
      if (kind === 'unknown') assert.match(sentence, /変更後.*失敗 1/);
      if (kind === 'unattributed') assert.match(sentence, /実行者/);
    }
    assert.doesNotMatch(JSON.stringify(runtime.read(id)), /PRIVATE|APP_OBSERVATION/);
  }
});
