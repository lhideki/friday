import assert from 'node:assert/strict';
import test from 'node:test';
import {ResponseProblem, type Fields} from '../../src/models/schema.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';
import {parseWorkflow, workflowFormat} from '../../src/workflows/workflow-schema.ts';

const title = 'Preparations';
const summary = 'List the sequence.';
const points = ['Confirm the venue.'];
const section = {heading: 'Items', body: 'Bring a notebook.'};

test('文章の要件、本文、分析、最終編集で、受理できる長さと件数を応答定義に含めます', () => {
  for (const kind of ['document', 'general', 'analysis']) {
    for (const allowJoins of [false, true]) {
      const fields = (id: string): Fields => workflowFormat(kind, id, allowJoins).json_schema.schema.properties;
      const text = (maxLength: number) => ({type: 'string', minLength: 1, maxLength});
      const list = (maxItems: number, length: number) => ({type: 'array', minItems: 1, maxItems, items: text(length)});
      for (const id of ['T1', 'T4']) {
        assert.deepEqual(fields(id).title, text(48));
        assert.deepEqual(fields(id).summary, text(300));
      }
      for (const id of ['T1', 'T3']) assert.deepEqual(fields(id).points, list(8, 240));
      if (kind !== 'analysis') {
        const t1 = fields('T1');
        assert.deepEqual(t1.criteria, list(4, 120));
        const d = t1.delegation;
        assert.ok(d.type === 'object');
        assert.deepEqual(d.properties.production, text(160));
        assert.deepEqual(d.properties.analysis, text(160));
      } else assert.ok(!Object.hasOwn(fields('T1'), 'criteria'));
      for (const id of ['T2', 'T4']) {
        const l = fields(id).sections;
        assert.ok(l.type === 'array' && l.items.type === 'object');
        assert.deepEqual([l.minItems, l.maxItems], [1, 12]);
        assert.deepEqual(l.items.properties, {heading: text(48), body: text(2300)});
      }
    }
  }
});

test('不正な値や未知のキーを引用せず、再作成が必要な項目と制限を伝えます', () => {
  function rejects(id: string, body: unknown, hint: RegExp) {
    assert.throws(
      () => parseWorkflow('general', id, body),
      (error: unknown) => {
        assert.ok(error instanceof ResponseProblem);
        assert.match(error.message, hint);
        assert.doesNotMatch(error.message, /PRIVATE_CONTENT/);
        return true;
      }
    );
  }
  const extra = 'PRIVATE_CONTENT'.repeat(200);
  rejects('T1', {title, summary, points, criteria: [extra]}, /criteria.*120/);
  rejects('T1', {title, summary, points, criteria: []}, /criteria.*4/);
  rejects('T2', {sections: [{...section, body: extra}]}, /body.*2300/);
  rejects('T3', {points: Array(9).fill('PRIVATE_CONTENT')}, /points.*8/);
  rejects('T3', {points: [extra]}, /points.*240/);
  rejects('T4', {title, summary: extra, sections: [section]}, /summary.*300/);
  rejects('T4', {title, summary, sections: [{...section, heading: extra}]}, /heading.*48/);
  rejects('T4', {title, summary, sections: [], PRIVATE_CONTENT: 'PRIVATE_CONTENT'}, /項目/);
});

test('従来の省略形と既存の境界値を受け入れ、引き継ぎ全体のバイト上限も維持します', () => {
  const legacy = {title, summary, points};
  assert.deepEqual(parseWorkflow('general', 'T1', legacy), {...legacy, criteria: []});
  const full = {
    title: 'a'.repeat(48),
    summary: 'b'.repeat(300),
    sections: [{heading: 'a'.repeat(48), body: 'b'.repeat(2300)}]
  };
  assert.deepEqual(parseWorkflow('document', 'T4', full), full);
  assert.deepEqual(parseWorkflow('general', 'T4', {...full, title: ' ' + full.title + ' '}), full);
  const sections = Array(4).fill({heading: '節', body: '文'.repeat(1000)});
  assert.throws(() => parseWorkflow('document', 'T2', {sections}), ResponseProblem);
  assert.throws(() => parseWorkflow('analysis', 'T3', {points: Array(8).fill('字'.repeat(240))}), ResponseProblem);
});

test('長すぎる要約を両編成で編集担当へ差し戻し、応答内容を転送せずに修正できます', async t => {
  for (const strategy of ['single', 'hierarchical']) {
    const {provider, chats} = await fakeProvider(undefined, {
      T1: {title, summary, points, criteria: ['List the essentials.']},
      T2: {sections: [section]},
      T3: {points},
      T4: {title, summary, sections: [section], lead: 'answer'}
    });
    const complete = provider.complete;
    let edited = false;
    provider.complete = async call => {
      const result = await complete(call);
      if (call.task === 'T4' && !edited) {
        edited = true;
        assert.ok(result.text);
        const article = JSON.parse(result.text);
        article.summary = 'PRIVATE_CONTENT'.repeat(21);
        return {...result, text: JSON.stringify(article)};
      }
      return result;
    };
    const r = new Runtime({dir: ':memory:', provider});
    t.after(() => r.close());
    const s = await r.wait(
      r.start({mission: 'What should I bring to an orientation?', strategy, budget: 1_500_000, seconds: 300})
    );
    assert.equal(s.status, 'completed');
    const events = r.read(s.id).events;
    const invalid = events.filter(e => e.type === 'invalid');
    assert.equal(invalid.length, 1);
    assert.match(invalid[0].text, /summary.*300/);
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE_CONTENT/);
    assert.deepEqual(events.find(e => e.type === 'retry')?.targets, ['T4']);
    for (const call of chats.filter(c => ['T1', 'T2', 'T3', 'T4'].includes(c.task))) {
      assert.ok(!call.prompt.includes(JSON.stringify(call.schema)), call.task);
      for (const key of call.schema.required) assert.ok(call.prompt.includes(key), key);
    }
    const edits = chats.filter(c => c.task === 'T4');
    assert.ok(edits.length >= 2);
    assert.ok(edits[1].prompt.includes('応答形式を確認してください。summary'));
    assert.doesNotMatch(edits[1].prompt, /PRIVATE_CONTENT/);
    assert.equal(chats.filter(c => c.task === 'T1').length, 1);
    assert.ok(s.cost <= s.plan.config.budget);
  }
});
