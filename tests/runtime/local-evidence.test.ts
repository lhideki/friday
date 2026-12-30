import assert from 'node:assert/strict';
import test from 'node:test';
import {Runtime} from '../../src/runtime/runtime.ts';
import {explainOperations, type LocalGrant} from '../../src/runtime/local-operations.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const mission = '二つの記録を照合して、共通の参照名を簡潔に答えてください。';
const title = '照合',
  summary = '記録を確認しました。',
  sections = [{heading: '回答', body: '未確認'}];
const replies = {
  T1: {title, summary, points: ['対象の照合'], criteria: ['原文の確認']},
  T2: {sections},
  T3: {points: ['原文と照合します。']},
  T4: {title, summary, sections}
};

function example(discloseReads: boolean, full: boolean) {
  let calls = 0;
  const items = ['甲', '乙'].map(tag => '目録🗂'.repeat(1500) + tag + '参照名【共通の印】' + '記入欄'.repeat(1200));
  const grant: LocalGrant = {
    mission,
    discloseReads,
    open: () => ({
      plan: {reads: 2, changes: 0, required: ['inspect']},
      limits: {calls: 2, turns: 2, changes: 0},
      tools: [{kind: 'read', name: 'inspect'}],
      choose: async ({turns}) =>
        turns === 1
          ? {
              kind: 'next',
              actions: items.map((_, i) => ({
                name: 'inspect',
                argumentsJson: JSON.stringify({i, tag: 'DO_NOT_FORWARD'})
              }))
            }
          : {
              kind: 'ready',
              sources: [1, 2],
              ...(!full ? {focus: items.map((_, i) => ({index: i + 1, from: 0, find: '参照名'}))} : {})
            },
      invoke: async action => {
        calls++;
        return {ok: true, truncated: false, data: items[JSON.parse(action.argumentsJson).i]};
      }
    })
  };
  return {grant, count: () => calls};
}
for (const strategy of ['single', 'hierarchical']) {
  for (const mode of ['matched', 'too_long', 'private']) {
    test(strategy + ' で選択した原文を両方とも原稿担当へ渡せた場合だけ生成します (' + mode + ')', async t => {
      const {provider, chats} = await fakeProvider(undefined, replies);
      const complete = provider.complete!.bind(provider);
      provider.complete = async call => {
        const value = await complete(call);
        if (call.task !== 'T2' && call.task !== 'T4') return value;
        const text = call.prompt ?? '';
        const matches = [...text.matchAll(/【([^】]+)】/gu)].map(x => x[1]);
        const verified = call.task === 'T2' ? matches.length === 2 && matches[0] === matches[1] : matches.length === 1;
        const sections = [{heading: '回答', body: verified ? '【' + matches[0] + '】' : '未確認'}];
        const lead = call.format?.json_schema.schema.properties.lead ? 'answer' : undefined;
        return {...value, text: JSON.stringify(call.task === 'T2' ? {sections} : {title, summary, lead, sections})};
      };
      const runtime = new Runtime({dir: ':memory:', provider});
      t.after(() => runtime.close());
      const ex = example(mode !== 'private', mode === 'too_long');
      const id = runtime.startLocal(
        {mission, strategy, allowJoins: strategy !== 'single', languageRoles: true, agentTools: true, budget: 1500000},
        ex.grant
      );
      const s = await runtime.wait(id);
      const ok = mode === 'matched';
      assert.equal(s.status, ok ? 'completed' : 'failed');
      assert.equal(s.reserved, 0);
      assert.equal(ex.count(), 2);
      const receipt = s.localOperations!.receipt!;
      assert.equal(receipt.selectedReads, 2);
      assert.equal(receipt.handoffFailed, ok ? undefined : true);
      assert.equal(receipt.outcome, ok ? 'observed' : 'incomplete');
      assert.doesNotMatch(JSON.stringify(chats), /DO_NOT_FORWARD/);
      const trace = JSON.stringify(runtime.read(id));
      assert.doesNotMatch(trace, /DO_NOT_FORWARD|目録🗂/);
      const author = chats.filter(c => c.task === 'T2');
      if (!ok) {
        assert.equal(s.observation?.stop, 'operations');
        assert.match(explainOperations(receipt), /原稿担当/);
        assert.equal(author.length, 0);
        assert.ok(!chats.some(c => c.task === 'T4'));
        assert.doesNotMatch(JSON.stringify(chats), /目録🗂|共通の印/);
        return;
      }
      assert.equal(author.length, 1);
      const line = author[0].prompt.split('\n').find(l => l.startsWith('{') && l.includes('"entries"'))!;
      assert.deepEqual(JSON.parse(line).sources, [1, 2]);
      assert.deepEqual(
        JSON.parse(line).entries.map((e: {index: number}) => e.index),
        [1, 2]
      );
      assert.ok(chats.filter(c => c.prompt.includes('目録🗂')).every(c => c.task === 'T2'));
      const artifact = runtime.textFiles(s.id, s.rev, s.iteration)['answer.json'];
      assert.equal(JSON.parse(artifact).sections[0].body, '【共通の印】');
    });
  }
}
