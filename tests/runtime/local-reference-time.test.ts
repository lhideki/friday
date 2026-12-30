import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions} from '../../src/agents/local-actions.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import type {LocalGrant} from '../../src/runtime/local-operations.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const referenceTime = '2032-02-29T23:30:10.125Z';
const mission = '基準時刻から見て翌日の受付件数を UTC で調べてください。';
const nextDate = '2032-03-01';
const title = '受付の確認',
  summary = '件数を確認しました。',
  sections = [{heading: '結果', body: '記録を参照しました。'}];
const replies = {
  T1: {title, summary, points: ['対象日の確認'], criteria: ['原文と照合']},
  T2: {sections},
  T3: {points: ['原文の確認']},
  T4: {title, summary, sections}
};

function fixture(time?: string) {
  const asked: string[] = [],
    called: string[] = [];
  const program = localActions({
    mission,
    referenceTime: time,
    selectReadings: 'required',
    tools: [{kind: 'read', name: 'lookup', signature: 'day'}],
    plan: {reads: 1, changes: 0, required: ['lookup']},
    limits: {calls: 1, turns: 2, changes: 0},
    select: async ({prompt}) => {
      const {status, events} = JSON.parse(prompt.split('\n').at(-1)!);
      asked.push(status.referenceTime ?? 'absent');
      if (!status.referenceTime)
        return JSON.stringify({outcome: 'blocked', sources: [], focus: [], extension: [], actions: []});
      if (events.length) return JSON.stringify({outcome: 'ready', sources: [1], focus: []});
      const clock = new Date(status.referenceTime);
      clock.setUTCDate(clock.getUTCDate() + 1);
      const args = {day: clock.toISOString().slice(0, 10)};
      return JSON.stringify({
        outcome: 'next',
        actions: [{name: 'lookup', argumentsJson: JSON.stringify(args)}],
        sources: [],
        focus: [],
        extension: []
      });
    },
    invoke: async action => {
      const {day} = JSON.parse(action.argumentsJson);
      called.push(day);
      program.referenceTime = '2036-06-01T12:00:00.000Z';
      return {ok: true, truncated: false, data: '受付は3件です。'};
    }
  });
  return {program, called, asked};
}

test('ホストの UTC 基準を判断の間で固定し、経過時間や操作の証明と区別します', async () => {
  const {program, called, asked} = fixture(referenceTime);
  const result = await runOperations(program, new AbortController().signal);
  assert.deepEqual(called, [nextDate]);
  assert.deepEqual(asked, [referenceTime, referenceTime]);
  assert.equal(result.referenceTime, referenceTime);
  assert.deepEqual([result.receipt.outcome, result.receipt.attributed, result.receipt.changes], ['observed', 0, 0]);
  assert.ok(!JSON.stringify(result.receipt).includes(referenceTime));
});

test('未指定の基準を現在時刻で補いません', async () => {
  const {program, asked, called} = fixture();
  const result = await runOperations(program, new AbortController().signal);
  assert.deepEqual(asked, ['absent']);
  assert.equal(result.referenceTime, undefined);
  assert.equal(result.receipt.outcome, 'blocked');
  assert.equal(called.length, 0);
});

test('不正な暦日、曖昧な時刻、余分な文字や型の不一致を判断前に拒否します', async () => {
  for (const bad of [
    '2031-02-29T01:00:00.000Z',
    '2030-11-10',
    '2030-01-01T24:00:00.000Z',
    referenceTime.slice(0, -1),
    referenceTime + '\nOVERWRITE',
    referenceTime.replace('Z', '+01:00'),
    null,
    Date.now(),
    {value: referenceTime}
  ]) {
    const {program, asked, called} = fixture(bad as string);
    const result = await runOperations(program, new AbortController().signal);
    assert.equal(result.receipt.outcome, 'invalid');
    assert.equal(result.referenceTime, undefined);
    assert.equal(called.length + asked.length, 0);
  }
});

for (const strategy of ['single', 'hierarchical'] as const)
  for (const discloseReads of [true, false]) {
    test('基準時刻を許可された原稿の根拠とだけ共有します (' + strategy + ' / ' + discloseReads + ')', async t => {
      const {provider, chats} = await fakeProvider(undefined, replies);
      const runtime = new Runtime({dir: ':memory:', provider});
      t.after(() => runtime.close());
      const {program, called} = fixture(referenceTime);
      const grant: LocalGrant = {mission, discloseReads, open: () => program};
      const id = runtime.startLocal(
        {mission, strategy, allowJoins: strategy !== 'single', languageRoles: true, agentTools: true, budget: 1500000},
        grant
      );
      const result = await runtime.wait(id);
      assert.deepEqual(called, [nextDate]);
      const recipients = chats.filter(c => c.prompt.includes(referenceTime));
      assert.deepEqual(
        recipients.map(c => c.task),
        discloseReads ? ['T2'] : []
      );
      assert.ok(recipients.every(c => c.prompt.includes('受付は3件です。')));
      assert.ok(!JSON.stringify(runtime.read(id)).includes(referenceTime));
      assert.ok(!JSON.stringify(chats).includes('2036-06-01T12:00:00.000Z'));
      assert.equal(result.localOperations!.receipt!.outcome, discloseReads ? 'observed' : 'incomplete');
      assert.equal(result.reserved, 0);
    });
  }
