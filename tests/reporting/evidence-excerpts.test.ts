import assert from 'node:assert/strict';
import test from 'node:test';
import {markdown} from '../../src/reporting/report-export.ts';
import {exportSnapshot} from '../../src/reporting/report-files.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {authoredDocument} from '../../src/shared/report-layout.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider, searchResponse} from '../fixtures/research-fixture.ts';

const title = '結果',
  summary = '内容をまとめました。',
  heading = '記録';
const prefix = title + ' ' + summary + ' ' + heading + '：';
const source = 'A=120人日';
const partial = 'A=120人';
const background = '背景の説明です。';

function span(n: number) {
  const sentence = background.repeat(Math.floor((n - 1) / background.length));
  return sentence + '補'.repeat(n - 1 - sentence.length) + '。';
}

async function deliver(input: 'answer' | 'research', body: string, claim: string) {
  const direct = input === 'answer';
  const sections = [
    {heading, body: direct ? body : '確認しました。'},
    {heading: '条件', body: 'B=975件。'}
  ];
  const id = direct ? 'answer' : 'research-1';
  const document = JSON.stringify({
    title: '要旨',
    summary: '確認しました。',
    sections: [{kind: 'text', heading: '対象', body: claim + '。', sources: [id]}]
  });
  const {provider, chats, searches} = await fakeProvider(
    () => {
      const reply = searchResponse();
      const part = reply.output[1].content![0];
      part.text = body + '[1]';
      part.annotations![0].start_index = body.length;
      part.annotations![0].end_index = part.text.length;
      return reply;
    },
    {
      T1: {title: '対象', summary: '要約します。', points: ['元の値を確認します。']},
      T2: {sections},
      T3: {points: ['内容を確認します。']},
      T4: {title, summary, sections},
      REPORTER: {note: claim + '。', document}
    }
  );
  const r = new Runtime({dir: ':memory:', provider, pace: 0});
  try {
    const s = await r.wait(
      r.start({
        mission: direct ? '確認結果を説明してください。' : 'Web 検索で調査',
        strategy: 'single',
        model: 'gpt-6.2-sol',
        allowJoins: false,
        iterations: 1,
        languageRoles: true,
        budget: 5000000
      })
    );
    assert.equal(s.status, 'completed');
    assert.equal(s.reserved, 0);
    assert.equal(searches.length, direct ? 0 : 1);
    const reports = chats.filter(c => c.task === 'REPORTER');
    assert.equal(reports.length, 1);
    const data = JSON.parse(expectValue(reports[0].prompt.split('\n資料 ').at(-1)));
    const items: {id: string; excerpt?: string}[] = data.deliverables;
    const excerpt = items.find(d => d.id === id)?.excerpt ?? '';
    assert.ok(excerpt.length <= (direct ? 1600 : 3600));
    const snapshot = expectValue(exportSnapshot(r.db, s.id));
    const text = markdown(snapshot.report, snapshot.files);
    return {
      excerpt,
      text,
      authored: authoredDocument(snapshot.report),
      note: s.officerNotes?.Reporter?.note,
      cost: s.cost
    };
  } finally {
    r.close();
  }
}

test('回答と検索の抜粋境界で単位を分断せず、誤った引用を所見と報告書に残しません', async () => {
  for (const input of ['answer', 'research'] as const) {
    const room = input === 'answer' ? 1600 - prefix.length : 3600;
    const body = span(room - partial.length) + source + '。追加の条件を確認します。';
    const wrong = await deliver(input, body, partial);
    assert.equal(wrong.authored, undefined);
    assert.ok(!wrong.text.includes(partial + '。'));
    assert.ok(!wrong.note?.includes(partial + '。'));
    assert.ok(wrong.text.includes(source));
    const valid = await deliver(input, body, source);
    assert.ok(valid.excerpt.includes(source));
    assert.ok(valid.authored);
    assert.equal(valid.cost, wrong.cost);
  }
});

test('長い本文の後半にある数量も対応先を維持し、別の項目に取り違えません', async () => {
  const body = span(1750) + source + '。';
  const result = await deliver('answer', body, 'B=975件');
  assert.ok(result.excerpt.includes('B=975件'));
  assert.ok(result.excerpt.includes('…'));
  assert.ok(result.authored);
  const swapped = await deliver('answer', body, 'A=975件');
  assert.equal(swapped.authored, undefined);
  assert.ok(!swapped.text.includes('A=975件'));
});

test('区切りのない長い一文では境界の数字を引用に使わず、元の回答を維持します', async () => {
  const prefixLength = 1600 - prefix.length;
  const body = '項'.repeat(prefixLength - ' A=$1'.length) + ' A=$12.30' + '説'.repeat(90) + '。';
  const result = await deliver('answer', body, 'A=$1');
  assert.ok(!result.authored);
  assert.ok(!result.excerpt.includes('A=$1'));
  assert.ok(result.text.includes('A=$12.30'));
  assert.ok(!result.text.includes('A=$1。'));
});

test('省略の直後に数字から始まる文があっても、数量を小数の一部として失いません', async () => {
  const body = '前提です。' + '字'.repeat(1700) + '。120人日。';
  const valid = await deliver('answer', body, '120人日');
  assert.ok(valid.authored);
  assert.ok(!valid.excerpt.includes('字'));
  const invalid = await deliver('answer', body, '120人');
  assert.equal(invalid.authored, undefined);
});
