import assert from 'node:assert/strict';
import test from 'node:test';
import {fileChecks} from '../../src/tools/verification/files.ts';
import {parseArtifact, artifactFiles, artifactName} from '../../src/workflows/artifact.ts';
import {requiredLanguages} from '../../src/planning/mission.ts';
import {fleetCheck} from '../../src/cli/fleet-check.ts';
import type {Files} from '../../src/contracts/index.ts';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {plan} from '../../src/planning/planner.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {createDashboard} from '../../src/server/server.ts';
import {isolatedPage} from '../../src/tools/verification/browser.ts';
import {counter} from '../fixtures/artifact-fixture.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {bilingual} from '../fixtures/bilingual-fixture.ts';
import {listen} from '../fixtures/http.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const mission = '最高のタスク管理ツールを作成してください。日英対応でお願いします。';
const filesFor = (replies: Record<string, object>) => {
  const files: Files = {};
  for (const id of ['T1', 'T2', 'T3', 'T4'])
    Object.assign(files, artifactFiles({id}, parseArtifact(id, replies[id]), files));
  return files;
};
const fail = (e: unknown) => {
  throw e;
};

test('命題や編成に依存するアプリの型、操作一覧、配色の選択肢を持ちません', async () => {
  const {provider} = await fakeProvider();
  for (const strategy of Object.keys(taxonomy.structures)) {
    for (const goal of [
      mission,
      '星座を観察するインタラクティブな星図アプリを作成してください。',
      '電卓を作ってください',
      'サークルのホームページを作成',
      '写真展の応募を管理するツールを作ってください。'
    ]) {
      const p = plan({strategy, mission: goal}, taxonomy.agents, provider.catalog);
      assert.deepEqual(p.issues, [], strategy + ' ' + goal);
      assert.equal(p.delivery.kind, 'artifact');
      assert.ok(p.tasks.filter(t => !t.webSearch).every(t => t.workflow === 'artifact'));
      assert.ok(p.tasks.filter(t => ['T2', 'T3'].includes(t.id)).every(t => t.skill === 'coding'));
    }
  }
  for (const text of [
    mission,
    '英語と日本語を切り替える',
    'Japanese and English interfaces',
    '日英で使える画面',
    'JA / EN 対応',
    '日本語・英語の併記'
  ])
    assert.deepEqual(requiredLanguages(text), ['ja', 'en']);
  for (const text of [
    '日本語のみ',
    '日英対応は不要です。',
    '英語の学習アプリ',
    '日本語から英語に翻訳できます',
    'Translate Japanese to English'
  ])
    assert.deepEqual(requiredLanguages(text), []);
  const a = filesFor(bilingual),
    b = filesFor(counter);
  assert.deepEqual(Object.keys(a), ['spec.json', 'artifact.txt', 'criteria.json', 'README.md']);
  for (const k of Object.keys(a)) assert.notEqual(a[k], b[k]);
  assert.equal(a['artifact.txt'], bilingual.T2.content);
  assert.equal(b['artifact.txt'], counter.T2.content);
});

test('英語を落とした設計を実装前に差し戻し、同じ命題で日本語と英語のアプリを実行します', async t => {
  const {provider, chats} = await fakeProvider(undefined, bilingual);
  const complete = provider.complete.bind(provider);
  let designs = 0;
  provider.complete = async request => {
    const result = await complete(request);
    if (request.task === 'T1' && !designs++)
      return {...result, text: JSON.stringify({...bilingual.T1, languages: ['ja']})};
    return result;
  };
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const s = await r.wait(r.start({mission, iterations: 2, budget: 1000000, languageRoles: true}));
  assert.equal(s.status, 'completed', JSON.stringify(s.reports.filter(c => !c.ok)));
  assert.equal(s.iteration, 2);
  assert.deepEqual(s.plan.delivery.requiredLanguages, ['ja', 'en']);
  assert.deepEqual(
    chats.slice(0, 2).map(c => c.task),
    ['T1', 'T1']
  );
  assert.match(chats[1].prompt, /feedback.*ja、en/);
  assert.equal(chats.filter(c => c.task === 'T2').length, 1);
  assert.equal(chats.filter(c => c.task === 'T3').length, 1);
  for (const [id, key] of [
    ['T1', 'contract'],
    ['T2', 'content'],
    ['T3', 'criteria'],
    ['T4', 'guide']
  ]) {
    const request = chats.find(c => c.task === id);
    assert.ok(request);
    assert.ok(request.schema.properties[key]);
    assert.ok(request.prompt.includes(mission));
    assert.doesNotMatch(request.prompt, /Daylist|priorityFilter|"compact"|"theme"|"panels"/);
  }
  assert.equal(s.reserved, 0);
  assert.ok(s.cost > 0 && s.cost <= s.plan.config.budget);
  assert.ok(s.reports.every(c => c.ok));
  assert.equal(s.reports.filter(c => c.name.startsWith('言語切替')).length, 2);
  assert.equal(s.userChecks.length, 5);
  assert.ok(s.userChecks.every(c => c.ok));
  assert.deepEqual(expectValue(fleetCheck(r.db, s.id)).issues, []);
  const files = r.files(s.id, s.rev, s.iteration);
  assert.ok(files['preview.png'] && files['mobile.png']);
  assert.ok(!r.files(s.id, 1, 1)['result.html']);
  const server = createDashboard(r);
  const origin = await listen(server, t);
  const base = origin + '/apps/' + s.id + '/1/2/';
  const download = await fetch(base + 'result.html');
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition') ?? '', /attachment.*result\.html/);
  assert.match(download.headers.get('content-security-policy') ?? '', /sandbox/);
  assert.equal(download.headers.get('content-type'), 'application/octet-stream');
  assert.equal(await download.text(), bilingual.T2.content);
  assert.equal(files['result.html'], bilingual.T2.content);
  assert.equal((await fetch(base + 'engine.js')).status, 404);
  const raw = await fetch(base + 'artifact.txt');
  assert.match(raw.headers.get('content-type') ?? '', /text\/plain/);
  assert.equal(await raw.text(), bilingual.T2.content);
  await isolatedPage(
    r.textFiles(s.id, s.rev, s.iteration),
    undefined,
    async (page, unexpected) => {
      await page.click('#en');
      assert.equal(await page.innerText('#submit'), 'Add task');
      await page.fill('#title', 'Review 予定表');
      await page.selectOption('#priority', 'high');
      await page.click('#submit');
      await page.click('#toggle1');
      await page.reload();
      assert.equal(await page.innerText('h1'), 'My tasks');
      assert.match(await page.innerText('#row1'), /High/);
      await page.click('#ja');
      assert.match(await page.innerText('#row1'), /Review 予定表[\s\S]*高/);
      await page.click('#edit1');
      await page.fill('#title', '次回の準備');
      await page.click('#submit');
      await page.fill('#query', 'NO MATCH');
      assert.equal(await page.locator('#row1').count(), 0);
      await page.fill('#query', '準備');
      await page.click('#remove1');
      await page.click('#restore');
      for (const lang of ['ja', 'en']) {
        await page.click('#' + lang);
        for (const width of [320, 390, 1280]) {
          await page.setViewportSize({width, height: 800});
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
          assert.match(await page.innerText('#list'), /次回の準備/);
        }
      }
      assert.deepEqual(unexpected, []);
    },
    fail
  );
});

test('同じ依頼の別実行に、前回の画面、動作、仕様を使い回しません', async t => {
  const {provider} = await fakeProvider();
  const complete = provider.complete.bind(provider);
  let second = false;
  const alternatives: Record<string, object> = {
    T1: {
      ...counter.T1,
      title: '入場記録',
      contract: '入場するたびに直近の入場を表示します。',
      requirements: ['直近の入場を表示します']
    },
    T3: {
      criteria: [
        {
          requirement: '直近の入場を表示します',
          steps: [
            {op: 'click', id: 'record', value: ''},
            {op: 'reload', id: '', value: ''},
            {op: 'contains', id: 'recent', value: '1件目'}
          ]
        }
      ]
    },
    T2: {
      content:
        '<!doctype html><button id="record">入場</button><ol id="recent"></ol><script>const log=JSON.parse(localStorage.log||"[]");function show(){recent.textContent=log.length+"件目"}record.onclick=()=>{log.push(Date.now());localStorage.log=JSON.stringify(log);show()};show()</script>'
    },
    T4: {guide: '入場ボタンで時刻を記録します。'}
  };
  provider.complete = async request => {
    const result = await complete(request);
    return second && request.task && alternatives[request.task]
      ? {...result, text: JSON.stringify(alternatives[request.task])}
      : result;
  };
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const run = async () => {
    const s = await r.wait(
      r.start({mission: '来場者を記録するアプリを作ってください。', strategy: 'single', budget: 300000, iterations: 1})
    );
    assert.equal(s.status, 'completed', JSON.stringify(s.reports.filter(c => !c.ok)));
    return r.textFiles(s.id, s.rev, s.iteration);
  };
  const a = await run();
  second = true;
  const b = await run();
  assert.match(a['artifact.txt'], /来場者数/);
  assert.match(b['artifact.txt'], /入場/);
  assert.doesNotMatch(b['artifact.txt'], /来場者数/);
  assert.match(a['artifact.txt'], /total/);
  assert.doesNotMatch(b['artifact.txt'], /total/);
  assert.match(b['artifact.txt'], /log\.push/);
  for (const name of ['artifact.txt', 'spec.json', 'criteria.json', 'README.md']) assert.notEqual(a[name], b[name]);
});
test('個別のコードやパスを検査手順に混入させず、置換は一意な箇所だけに制限します', () => {
  for (const extension of ['../../index.html', 'app.js', 'js\0', '/x', 'html%00']) {
    assert.throws(() => artifactName(extension));
    assert.throws(() => parseArtifact('T1', {...counter.T1, extension}));
  }
  for (const record of [{content: ''}, {content: '文'.repeat(20000)}, {...counter.T2, path: 'out.js'}])
    assert.throws(() => parseArtifact('T2', record));
  const reject = (steps: object[]) =>
    assert.throws(() => parseArtifact('T3', {criteria: [{requirement: '検査', steps}]}));
  const step = (op: string, id = '', value = '') => ({op, id, value});
  for (const invalid of [
    step('eval', '', 'javascript:'),
    step('continue'),
    step('visible', '#id'),
    step('press', 'id', 'Meta+Q'),
    step('fill', '', 'test')
  ])
    reject([invalid, step('visible', 'ok')]);
  reject([step('click', 'ok')]);
  const files = filesFor(counter);
  for (const before of ['missing', 'total'])
    assert.throws(() => artifactFiles({id: 'T2'}, {edits: [{before, after: '改変'}]}, files));
  assert.equal(files['artifact.txt'], counter.T2.content);
});

test('前提を指定した試験のみ状態を引き継ぎ、表示されない文字や外部の参照を見逃しません', async () => {
  const shared = {
    ...counter,
    T3: {
      criteria: [
        ...counter.T3.criteria,
        {
          requirement: '前の結果を継承',
          steps: [
            {op: 'continue', id: '', value: ''},
            {op: 'contains', id: 'total', value: '1'}
          ]
        },
        {requirement: '独立した初期状態', steps: [{op: 'contains', id: 'total', value: '0'}]}
      ]
    }
  };
  const checks = await fileChecks(filesFor(shared), {interactive: true});
  assert.ok(
    checks.every(c => c.ok),
    JSON.stringify(checks)
  );
  assert.deepEqual(
    checks.filter(c => c.stepsPassed).map(c => c.stepsPassed),
    [3, 2, 1]
  );
  for (const extra of [
    '<img src="https://invalid.invalid/sample">',
    '<style>#total{display:none}</style>',
    '<script>throw Error("failure")</script>'
  ]) {
    const bad = await fileChecks(filesFor({...counter, T2: {content: counter.T2.content + extra}}), {
      interactive: true
    });
    assert.ok(
      bad.some(c => !c.ok),
      extra
    );
  }
});

test('表示言語を申告しただけでは対応済みにしません', async () => {
  const files = filesFor({...counter, T1: {...counter.T1, languages: ['ja', 'en']}});
  const checks = await fileChecks(files, {requiredLanguages: ['ja', 'en'], interactive: true});
  assert.ok(checks.some(c => !c.ok && /言語切替後に en/.test(c.name)));
});

test('ブラウザー用でないファイルも同じ編成・受入手順で作成し、ホスト上で実行しません', async t => {
  const text = 'import sys\nprint(sum(int(line) for line in sys.stdin))\n';
  const {provider, chats} = await fakeProvider(undefined, {
    T1: {
      title: '整数の和',
      summary: '行ごとの数値を加算します。',
      extension: 'py',
      languages: [],
      contract: '標準入力の各行を整数に変換して合計します。',
      requirements: ['標準入力を使います']
    },
    T2: {content: text},
    T3: {criteria: [{requirement: '標準入力を使います', steps: [{op: 'includes', id: '', value: 'sys.stdin'}]}]},
    T4: {guide: '整数を1行ずつ標準入力から渡します。'}
  });
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const s = await r.wait(
    r.start({
      mission: '標準入力の整数の和を表示する Python スクリプトを作成してください。',
      budget: 1000000,
      iterations: 1
    })
  );
  assert.equal(s.plan.delivery.kind, 'artifact');
  assert.equal(s.status, 'completed', JSON.stringify(s.reports));
  assert.equal(s.plan.delivery.file, 'result.py');
  assert.equal(r.files(s.id, 1, 1)['result.py'], text);
  assert.equal(r.files(s.id, 1, 1)['preview.png'], undefined);
  assert.ok(chats.every(c => !/タスク管理|カウンター|QuickJS|Orbit/.test(c.prompt)));
  assert.ok(s.reports.some(c => c.name === '標準入力を使います' && c.ok));
  const wrong = await fileChecks({...r.textFiles(s.id, 1, 1), 'artifact.txt': 'pass'}, {});
  assert.ok(wrong.some(c => !c.ok && c.target === 'T2'));
});
test('試験が全件成功していても、仕様の必須条件に対応する試験が抜けていれば設計担当に差し戻します', async () => {
  const files = filesFor({
    ...counter,
    T1: {...counter.T1, requirements: ['来場者数を保存します', '入力が空なら保存しません']}
  });
  const checks = await fileChecks(files, {interactive: true});
  assert.ok(checks.some(c => !c.ok && c.target === 'T3' && c.name.includes('入力が空なら保存しません')));
});

test('動的に増えた項目を選択し、選択を解除し、削除した後の状態まで試験できます', async () => {
  const step = (op: string, id: string, value = '') => ({op, id, value});
  const requirement = '追加した項目を選択・解除・削除できます';
  const files = filesFor({
    ...counter,
    T1: {...counter.T1, requirements: [requirement]},
    T2: {
      content:
        '<button id="add" onclick="list.innerHTML=\'<input id=pick type=checkbox>item\'">add</button><p id="list"></p><button id="clear" onclick="list.textContent=\'empty\'">clear</button>'
    },
    T3: {
      criteria: [
        {
          requirement,
          steps: [
            step('click', 'add'),
            step('click', 'pick'),
            step('checked', 'pick'),
            step('click', 'pick'),
            step('unchecked', 'pick'),
            step('click', 'clear'),
            step('notContains', 'list', 'item')
          ]
        }
      ]
    }
  });
  const checks = await fileChecks(files, {interactive: true});
  assert.ok(
    checks.every(c => c.ok),
    JSON.stringify(checks)
  );
  assert.equal(checks.find(c => c.name === requirement)?.stepsPassed, 7);
});

test('独立した手順に前提状態が不足すると試験担当だけに差し戻し、修正後に再検査します', async t => {
  const requirements = ['記録後に1を表示します', 'もう一度記録すると2になります'];
  const event = {op: 'click', id: 'count', value: ''};
  const trial = (index: number) => ({
    requirement: requirements[index],
    steps: [event, {op: 'value', id: 'total', value: String(index + 1)}]
  });
  const sample = {...counter, T1: {...counter.T1, requirements}, T3: {criteria: [trial(0), trial(1)]}};
  const original = filesFor(sample);
  const findings = await fileChecks(original, {interactive: true});
  assert.deepEqual(
    findings.filter(c => !c.ok).map(c => c.target),
    ['T3']
  );
  assert.match(expectValue(findings.find(c => !c.ok)).name, /continue/);
  assert.ok(findings.find(c => c.name === requirements[0])?.ok);
  const {provider, chats} = await fakeProvider(undefined, sample);
  const complete = provider.complete.bind(provider);
  provider.complete = async call => {
    const reply = await complete(call);
    if (call.task === 'T3' && chats.filter(c => c.task === 'T3').length === 2) {
      const second = trial(1);
      second.steps.unshift({op: 'continue', id: '', value: ''});
      reply.text = JSON.stringify({criteria: [trial(0), second]});
    }
    return reply;
  };
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const state = await r.wait(
    r.start({
      mission: '繰り返し記録できるカウンターアプリを作成してください。',
      budget: 1000000,
      iterations: 2,
      strategy: 'hierarchical',
      allowJoins: false
    })
  );
  assert.equal(state.status, 'completed');
  assert.equal(chats.filter(c => c.task === 'T2').length, 1);
  assert.equal(chats.filter(c => c.task === 'T3').length, 2);
  assert.ok(state.reports.every(c => c.ok));
  assert.equal(state.reserved, 0);
  assert.equal(r.textFiles(state.id, state.rev, state.iteration)['artifact.txt'], original['artifact.txt']);
});

test('完成ファイルを説明文で代用できず、実装の不具合は試験担当の修正で隠しません', async () => {
  const files = filesFor(counter);
  const missing = await fileChecks(
    {...files, 'artifact.txt': '操作可能なファイルを作成しました。'},
    {interactive: true}
  );
  assert.ok(missing.some(c => !c.ok && c.target === 'T2' && c.name.includes('本体')));
  const broken = await fileChecks(
    {...files, 'artifact.txt': counter.T2.content.replace('++n', 'n')},
    {interactive: true}
  );
  assert.ok(broken.some(c => !c.ok && c.target === 'T2' && c.name.includes('手順')));
  assert.ok(!broken.some(c => !c.ok && c.target === 'T3'));
});
