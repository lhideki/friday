import assert from 'node:assert/strict';
import test from 'node:test';
import type {OperationEvent, ToolKind} from '../../src/tools/operations/contract.ts';
import {collectReadings, readingNotice} from '../../src/tools/operations/readings.ts';

function observation(data: string, kind: ToolKind = 'read', truncated = false): OperationEvent {
  return {
    kind,
    call: {name: 'view', argumentsJson: '{"internal":"PRIVATE_ARGUMENT"}'},
    result: {ok: true, data, truncated}
  };
}
const parse = (text: string) => JSON.parse(text.split('\n').at(-1)!);

test('取得できなかった内容や書込の結果を保存せず、変更の前後と取得元の不足を伝えます', () => {
  const input = [
    observation('old'),
    observation('PRIVATE_PART', 'read', true),
    observation('PRIVATE_DESCRIBE', 'describe'),
    observation('PRIVATE_ACK', 'change'),
    observation('new'),
    observation('   ')
  ];
  const readings = collectReadings(input);
  assert.doesNotMatch(JSON.stringify(readings), /PRIVATE/);
  const result = parse(readingNotice(readings, 'value', 2000));
  assert.equal(result.omitted, false);
  assert.equal(result.lastChange, 4);
  assert.deepEqual(result.unavailable, {truncated: 1, failed: 0, empty: 1});
  assert.deepEqual(
    result.entries.map((x: {index: number; data: string}) => [x.index, x.data]),
    [
      [1, 'old'],
      [5, 'new']
    ]
  );
  assert.equal(
    result.entries.some((e: {excerpt: boolean}) => e.excerpt),
    false
  );
});
test('短い結果と大きな読取を両方残し、長さの差で小さな結果や順序を失いません', () => {
  const page = 'abc '.repeat(1600) + 'the observed change is small. ' + 'more data'.repeat(600);
  const view = parse(
    readingNotice(
      collectReadings([observation(page), observation('small'), observation(page)]),
      'Which observed change?',
      2100
    )
  );
  assert.equal(view.omitted, true);
  assert.deepEqual(
    view.entries.map((x: {index: number}) => x.index),
    [1, 2, 3]
  );
  assert.equal(view.entries[1].data, 'small');
  for (const x of [view.entries[0], view.entries[2]]) {
    assert.equal(x.excerpt, true);
    assert.match(x.data, /observed change/);
    assert.equal(x.data, page.slice(x.start, x.end));
  }
});
test('各ページの引用は文字境界を守り、制御文字と省略の表示を含めても入力の予約を超えません', () => {
  const text = '🧭\"\\\u0001🌙改行\n'.repeat(250);
  const readings = collectReadings(Array.from({length: 16}, () => observation(text)));
  for (const limit of [0, 1, 128, 460, 560, 650, 830, 1024, 1950, 4096, 12288]) {
    const s = readingNotice(readings, 'guide', limit);
    assert.ok(Buffer.byteLength(s) <= limit);
    if (!s.includes('"entries"')) continue;
    const result = parse(s);
    assert.equal(result.omitted, true);
    assert.equal(result.entries.at(-1).index, 16);
    for (const part of result.entries) {
      assert.equal(part.data, Array.from(text).slice(part.start, part.end).join(''));
      assert.equal(part.data.isWellFormed(), true);
      assert.ok(part.end > part.start);
    }
  }
});
test('短い読取が多い場合は一律の枠を要求せず収まる全件を渡します', () => {
  const readings = collectReadings(Array.from({length: 16}, () => observation('1')));
  const report = parse(readingNotice(readings, '', 2180));
  assert.equal(report.entries.length, 16);
  assert.equal(report.omitted, false);
});
