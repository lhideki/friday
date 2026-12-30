import assert from 'node:assert/strict';
import test from 'node:test';
import {localActions, type ActionQuestion, type LocalActions} from '../../src/agents/local-actions.ts';
import {runOperations} from '../../src/tools/operations/session.ts';
import {collectReadings, readingNotice} from '../../src/tools/operations/readings.ts';

const read = {name: 'inspect', argumentsJson: '{"id":52}'};
const mission = '中央資料室の残数と末尾の管理番号を照合してください。';
const subject = '中央資料室 "在庫" 27';
const end = '管理番号 409';
const hidden = '内部の未表示行';
const data = '🧭'.repeat(400) + subject + '部材'.repeat(1650) + hidden + '部材'.repeat(2450) + end;
const first = JSON.stringify({outcome: 'next', plan: {reads: 1, changes: 0, required: ['inspect']}, actions: [read]});
const stop = JSON.stringify({outcome: 'blocked', focus: [], sources: []});
const finish = (...terms: string[]) =>
  JSON.stringify({outcome: 'ready', sources: [1], focus: terms.map(find => ({index: 1, from: 0, find}))});
const view = (q: ActionQuestion) => JSON.parse(q.prompt.split('\n').at(-1)!);
const text = (q: ActionQuestion) => {
  const row = view(q).events[0];
  return (row.windows ?? [row.window]).map((w: {data: string}) => w?.data).join('\n');
};

async function run(choose: (q: ActionQuestion) => string, body = data, options: Partial<LocalActions> = {}) {
  const chars = Array.from(body);
  const width = 3000;
  const slice = (at: number) => chars.slice(at, at + width).join('');
  const prompts: ActionQuestion[] = [];
  let reads = 0;
  const host = localActions({
    mission,
    opening: 'compact',
    selectReadings: 'required',
    tools: [{name: 'inspect', kind: 'read', signature: 'id'}],
    limits: {calls: 4, turns: 3, changes: 0},
    autoPage: 'batch',
    invoke: async (_, __, ___, snapshot) => {
      reads++;
      return {ok: true, truncated: true, data: slice(0), page: {snapshot: snapshot!, length: chars.length}};
    },
    readPage: async p => ({...p, data: slice(p.from)}),
    select: async q => {
      prompts.push(q);
      return prompts.length === 1 ? first : choose(q);
    },
    ...options
  });
  const {receipt, events} = await runOperations(host, new AbortController().signal);
  assert.equal(reads, 1);
  for (const q of prompts) assert.ok(Buffer.byteLength(JSON.stringify(view(q).events)) <= 12600);
  return {receipt, events, prompts};
}

test('自動で結合した長い原文から依頼に一致する箇所と末尾を同じ判断で照合できます', async () => {
  const {receipt, events, prompts} = await run(q =>
    text(q).includes(subject) && text(q).includes(end) ? finish(subject, end) : stop
  );
  assert.equal(receipt.outcome, 'observed');
  assert.deepEqual([receipt.calls, receipt.turns, receipt.pageCalls, receipt.automaticPageTurns], [3, 3, 2, 1]);
  assert.equal(prompts.length, 2);
  const [row] = view(prompts[1]).events;
  assert.equal(row.argumentsJson, read.argumentsJson);
  assert.deepEqual([row.truncated, row.omitted, row.windows.length], [false, true, 2]);
  assert.ok(row.windows[0].end <= row.windows[1].start);
  for (const w of row.windows) {
    assert.equal(w.length, Array.from(data).length);
    assert.equal(w.data, Array.from(data).slice(w.start, w.end).join(''));
  }
  assert.deepEqual(view(prompts[1]).coverage.whole, []);
  assert.deepEqual(view(prompts[1]).coverage.seen, [1]);
  const packet = readingNotice(collectReadings(events), mission, 1100);
  assert.ok(packet.includes(JSON.stringify(subject).slice(1, -1)) && packet.includes(end));
  assert.ok(!packet.includes(hidden));
});

test('文字列の一致は位置の手がかりに限り、未表示の中間行や根拠全体を選択できません', async () => {
  for (const args of [[hidden], [], ['中央資料室 "在庫" 26']]) {
    const {receipt, prompts} = await run(() => finish(...args));
    assert.equal(receipt.outcome, 'blocked');
    assert.equal(receipt.decision, 'invalid');
    assert.equal(text(prompts[1]).includes(subject), true);
    assert.equal(text(prompts[1]).includes(hidden), false);
  }
});

test('別の対象、短い一致だけの依頼、全体を表示できる場合は従来の表示を保ちます', async () => {
  for (const [request, body] of [
    ['南の資料だけ確認します。', data],
    ['中央資', data],
    [mission, subject + 'x'.repeat(3400) + end]
  ]) {
    const {prompts} = await run(() => stop, body, {mission: request});
    const [row] = view(prompts[1]).events;
    assert.equal(row.windows, undefined);
    assert.ok(row.window.data.endsWith(end));
    assert.equal(row.omitted, body === data);
  }
});

test('手動で指定した続きは別の範囲に差し替えません', async () => {
  const {prompts, receipt} = await run(
    q => {
      const [row] = view(q).events;
      if (!row.more) return stop;
      return JSON.stringify({
        outcome: 'more',
        actions: [],
        extension: [],
        sources: [],
        focus: [{index: 1, from: row.more.from, find: ''}]
      });
    },
    data,
    {autoPage: undefined}
  );
  assert.equal(receipt.pageCalls, 2);
  assert.equal(receipt.automaticPageTurns, undefined);
  const [row] = view(prompts[2]).events;
  assert.equal(row.windows, undefined);
  assert.ok(row.window.data.endsWith(end));
});

test('破損した続きは完全な読取や一致箇所に変換しません', async () => {
  const {prompts, receipt, events} = await run(() => finish(subject), data, {
    readPage: async p => ({...p, from: p.from + 1, data: 'x'.repeat(3000)})
  });
  assert.notEqual(receipt.outcome, 'observed');
  assert.equal(receipt.failures, 1);
  assert.equal(collectReadings(events).pages.length, 0);
  for (const q of prompts.slice(1)) assert.equal(view(q).events[0].windows, undefined);
});

test('新しい一致を示す際に末尾にあった別の一致を隠さず、必要なら先頭側を縮めます', async () => {
  const plain = '🧭'.repeat(200) + subject + '材'.repeat(8200) + end;
  const prior = await run(() => stop, plain, {mission: '別の場所'});
  const tail = view(prior.prompts[1]).events[0].window;
  const note = '管理番号確認済';
  assert.ok(tail.start > 600);
  for (const gap of [0, 1, 120, 305]) {
    const chars = Array.from(plain);
    const start = tail.start + gap;
    chars.splice(start, note.length, ...note);
    const {prompts, receipt} = await run(q => (text(q).includes(note) ? finish(note, end) : stop), chars.join(''));
    assert.equal(receipt.outcome, 'observed', String(gap));
    assert.equal(receipt.calls, 3);
    const row = view(prompts[1]).events[0];
    const parts = row.windows ?? [row.window];
    assert.ok(parts.at(-1).data.endsWith(end));
    assert.ok(parts.at(-1).start <= start);
    if (gap === 0) assert.equal(parts.length, 1);
    if (gap === 305) assert.ok(parts.length === 2 && parts[0].data.includes(subject));
    for (const part of parts) assert.equal(part.data, chars.slice(part.start, part.end).join(''));
  }
});

test('末尾の境界をまたぐ4文字の一致も途中からの表示に変えません', async () => {
  const plain = 'な'.repeat(200) + subject + '品'.repeat(8200) + end;
  const r = await run(() => stop, plain);
  const [row] = view(r.prompts[1]).events;
  assert.equal(row.windows.length, 2);
  const start = row.windows[1].start - 1;
  const chars = Array.from(plain);
  chars.splice(start, 4, ...'部品所在');
  const request = mission + '部品所在';
  const {receipt, prompts} = await run(
    q => (text(q).includes('部品所在') ? finish('部品所在', end) : stop),
    chars.join(''),
    {mission: request}
  );
  assert.equal(receipt.outcome, 'observed');
  assert.ok(text(prompts[1]).includes(subject));
});
