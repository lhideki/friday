import assert from 'node:assert/strict';
import type {TestContext} from 'node:test';
import test from 'node:test';
import {fleetCheck} from '../../src/cli/fleet-check.ts';
import type {MissionInput, Run, RunEvent, Runner} from '../../src/contracts/index.ts';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {plan} from '../../src/planning/planner.ts';
import {coverageTerms, missionParts} from '../../src/planning/mission.ts';
import {savedOptions} from '../../src/planning/scope.ts';
import {exportSnapshot} from '../../src/reporting/report-files.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {touchRating} from '../../src/tools/verification/experience.ts';
import {project} from '../../web/fleet/observatory.ts';
import {expectValue} from '../fixtures/assertions.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const budget = 1_000_000;

function ledger(s: Run, events: RunEvent[]) {
  assert.equal(s.reserved, 0);
  assert.ok(events.every(e => e.total + e.reserved <= s.plan.config.budget));
  assert.equal(
    s.cost,
    events.filter(e => e.type === 'usage').reduce((a, b) => a + expectValue(b.cost), 0)
  );
  for (const e of events.filter(e => e.type === 'retry' && e.phase === 'enhancement')) {
    const quote = events.findLast(q => q.estimate && q.seq < e.seq);
    assert.ok(quote?.estimate);
    assert.equal(quote.role, 'Manager');
    assert.ok(e.budgetAudit);
    assert.equal(quote.estimate.ceiling, e.budgetAudit.required);
    assert.equal(e.budgetAudit.decision, 'approve');
  }
}

test('反復回数の明示、自動予算、共通モデル比較、査読辞退を手動予算の探索より優先します', () => {
  for (const strategy of Object.keys(taxonomy.structures)) {
    assert.ok(plan({budget, strategy}).config.adaptive, strategy);
    for (const options of [
      {},
      {budget, budgetMode: 'auto'},
      {budget, iterations: 1},
      {budget, iterations: 6},
      {budget, mode: 'uniform'},
      {budget, mode: 'single'},
      {budget, mission: 'タスク管理ツールを作成。追加査読は不要です。'}
    ])
      assert.ok(!plan({strategy, ...options}).config.adaptive, strategy);
  }
});

test('合格後も実測値が伸びる操作欄は目標まで改善し、Single の動作コードを作り直しません', async t => {
  const {provider, chats} = await fakeProvider();
  const complete = provider.complete.bind(provider);
  const sizes = [32, 36, 40, 44, 46];
  provider.complete = async req => {
    const response = await complete(req);
    if (req.task !== 'T2') return response;
    assert.ok(response.text != null);
    const payload = JSON.parse(response.text);
    const height = sizes.shift();
    const css =
      'button{font-size:16px;width:100px;height:' + height + 'px}button:focus-visible{outline:3px solid blue}';
    if (payload.content) payload.content = payload.content.replace('</style>', css + '</style>');
    else payload.edits = [{before: '</style>', after: css + '</style>'}];
    return {...response, text: JSON.stringify(payload)};
  };
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const s = await r.wait(
    r.start({budget, strategy: 'single', mission: '来場者の記録アプリを作成し、操作しやすさを評価してください。'})
  );
  assert.equal(s.status, 'completed');
  assert.equal(s.iteration, 5);
  assert.equal(sizes.length, 0);
  assert.ok(s.qualityHistory);
  assert.deepEqual(
    s.qualityHistory.map(h => h.after['押しやすさ']),
    [40, 60, 80, 90]
  );
  assert.ok(s.qualityHistory.every(h => h.accepted));
  assert.equal(chats.filter(c => c.task === 'T3').length, 1);
  assert.match(expectValue(chats.findLast(c => c.task === 'T2')).prompt, /現在 80 点.*目標 90 点/);
  assert.match(expectValue(chats.findLast(c => c.task === 'T2')).prompt, /"pixels":44/);
  assert.deepEqual(expectValue(fleetCheck(r.db, s.id)).issues, []);
  ledger(s, r.read(s.id).events);
});

test('最大反復が空なら、起動後に未達が増えた場合や同じ試験内で進んだ場合も修正を続けます', async t => {
  const {provider} = await fakeProvider();
  const r = new Runtime({
    dir: ':memory:',
    provider,
    runner: async () => {
      const current = checks++;
      if (!current) return [{name: '起動', ok: false, target: 'T2'}];
      return [
        {name: '起動', ok: true, target: 'T2'},
        ...['操作', '再読込'].map(name => ({name, ok: current >= 7, target: 'T3', stepsPassed: current}))
      ];
    },
    inspectUser: async () => Array(5).fill({name: '操作', ok: true})
  });
  t.after(() => r.close());
  let checks = 0;
  for (const options of [{budget}, {}, {budget, iterations: 3}]) {
    checks = 0;
    const s = await r.wait(
      r.start({...options, strategy: 'single', mission: '来場者のカウンターアプリを作ってください。'})
    );
    const {events} = r.read(s.id);
    assert.equal(s.iteration, options.iterations ?? 8);
    assert.equal(s.plan.config.iterations, options.iterations ?? null);
    assert.equal(s.status, options.iterations ? 'limit' : 'completed');
    assert.ok(s.observation);
    assert.equal(s.observation.stop, options.iterations ? 'iterations' : undefined);
    if (!options.iterations) {
      const advice = events
        .filter(e => e.type === 'observation' && expectValue(e.advice).issues.length)
        .map(e => e.advice);
      assert.ok(advice[1]);
      assert.equal(advice[1].issues.length, 2);
      assert.ok(advice.every(item => expectValue(item?.progress).stalled === 0));
      assert.equal(
        plan(savedOptions(s.plan.config, s.plan.resolved), taxonomy.agents, provider.catalog).config.iterations,
        null
      );
    }
    ledger(s, events);
  }
});

test('精算済みの形式不備も3回に固定せず、指定モデルと予算を維持します', async t => {
  const {provider, chats} = await fakeProvider();
  const complete = provider.complete.bind(provider);
  let failures = 4;
  provider.complete = async request => {
    const result = await complete(request);
    return request.task === 'T2' && failures-- > 0 ? {...result, text: '{}'} : result;
  };
  const r = new Runtime({
    dir: ':memory:',
    provider,
    runner: async () => [{name: '操作', ok: true, target: 'T2'}],
    inspectUser: async () => Array(5).fill({name: '操作', ok: true})
  });
  t.after(() => r.close());
  const s = await r.wait(r.start({budget, model: 'gpt-6.2-sol', strategy: 'single', decisions: false}));
  const {events} = r.read(s.id);
  assert.equal(s.status, 'completed');
  assert.equal(s.iteration, 5);
  assert.equal(events.filter(e => e.type === 'invalid').length, 4);
  assert.ok(
    chats
      .filter(c => c.task === 'T2')
      .slice(1)
      .every(c => c.prompt.includes('content は空にせず'))
  );
  assert.ok(chats.every(c => c.model === 'gpt-6.2-sol'));
  assert.equal(events.filter(e => e.type === 'model_change').length, 0);
  ledger(s, events);
});

test('応答形式の修正を挟んでも、解消しない操作の連続回数を見失いません', async t => {
  const {provider, chats} = await fakeProvider();
  const complete = provider.complete.bind(provider);
  let attempts = 0;
  provider.complete = async request => {
    const result = await complete(request);
    return request.task === 'T3' && ++attempts % 2 === 0 ? {...result, text: '{}'} : result;
  };
  const r = new Runtime({
    dir: ':memory:',
    provider,
    runner: async () => [{name: '同じ操作が未達です', ok: false, target: 'T3'}],
    inspectUser: async () => Array(5).fill({name: '操作', ok: true})
  });
  t.after(() => r.close());
  const s = await r.wait(r.start({budget, strategy: 'single', decisions: false}));
  assert.ok(s.briefing && s.observation?.progress);
  const patience = s.briefing.budgetPolicy.repairPatience;
  assert.equal(s.observation.stop, 'stalled');
  assert.equal(s.observation.progress.stalled, patience);
  assert.equal(attempts, 2 * patience + 1);
  assert.ok(
    chats
      .filter(c => c.task === 'T3')
      .slice(1)
      .every(c => c.prompt.includes('同じ操作が未達です'))
  );
  assert.ok(s.observation.remaining >= s.observation.required);
  ledger(s, r.read(s.id).events);
});

test('時間上限は既定で1時間とし、指定値と開始済みの上限を引き継ぎます', () => {
  const automatic = plan({budget});
  assert.equal(automatic.config.seconds, 3600);
  assert.ok(automatic.observer);
  assert.equal(automatic.config.seconds, automatic.observer.budgetPolicy.defaultSeconds);
  assert.ok(automatic.config.autoSeconds);
  for (const seconds of [1, 90, 180, 600, 3600, 7200, 86400]) {
    const fixed = plan({budget, seconds});
    assert.equal(fixed.config.seconds, seconds);
    assert.equal(fixed.config.autoSeconds, false);
    assert.equal(plan(savedOptions(fixed.config, fixed.resolved)).config.seconds, seconds);
  }
  for (const options of [
    {},
    {budget, budgetMode: 'auto'},
    {budget, iterations: 2},
    {budget, mode: 'uniform'},
    {budget, mission: 'タスク管理ツールを作成。追加査読は不要です。'}
  ])
    assert.equal(plan(options).config.seconds, 3600);
  const legacy: MissionInput = {...automatic.config, seconds: 90};
  delete legacy.autoSeconds;
  assert.equal(plan(savedOptions(legacy, automatic.resolved)).config.seconds, 90);
});

test('全編成で残予算に合わせて改善し、各段階で上限と検索・参加の条件を守ります', async () => {
  const runner: Runner = async (files, {measureControls}) => [
    {
      name: '操作欄',
      target: 'T2',
      ok: true,
      ...(measureControls
        ? {
            fuzzy: touchRating(measureControls, [
              {width: 320, fits: true, minSide: files['artifact.txt'].includes('min-height:48px') ? 48 : 34}
            ])
          }
        : {})
    }
  ];
  const inspectUser = async () => Array.from({length: 5}, (_, i) => ({ok: true, name: '操作 ' + i}));
  for (const strategy of Object.keys(taxonomy.structures)) {
    const {provider} = await fakeProvider();
    const r = new Runtime({dir: ':memory:', runner, inspectUser, provider});
    try {
      for (const cap of [150000, 185000, 225000, 280000, 400000, 650000, budget]) {
        const s = await r.wait(r.start({budget: cap, strategy, fault: false}));
        const {events} = r.read(s.id);
        const label = strategy + ' ' + cap;
        assert.equal(s.status, 'completed', label);
        assert.equal(s.plan.config.budget, cap, label);
        ledger(s, events);
        assert.deepEqual(expectValue(fleetCheck(r.db, s.id)).issues, [], label);
        assert.equal(s.searchUsed, 0, label);
        if (strategy === 'single') assert.ok(!events.some(e => e.type === 'role_joined'), label);
        if (cap === budget) assert.ok(s.plan.improvements?.includes('touch'), label);
      }
    } finally {
      r.close();
    }
  }
});

test('画面を実測し、手動予算で3反復を超えても異なる改善だけを確認します', async t => {
  const {provider, chats, searches} = await fakeProvider();
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const s = await r.wait(r.start({budget, strategy: 'swarm'}));
  const {events} = r.read(s.id);
  assert.equal(s.status, 'completed', expectValue(events.at(-1)).text);
  assert.ok(s.iteration > 3 && s.plan.config.adaptive);
  assert.deepEqual(new Set(s.plan.improvements), new Set(['controlText', 'focusRing', 'touch']));
  assert.ok(s.qualityHistory && s.report?.brief?.ratings && s.qualityStop != null);
  assert.ok(s.qualityHistory.every(h => h.accepted && h.cost > 0 && h.cost <= h.ceiling));
  assert.ok(s.report.brief.ratings.every(r => r.score >= expectValue(s.plan.observer).budgetPolicy.improvementTarget));
  assert.equal(chats.filter(c => c.task === 'T3').length, 1);
  assert.equal(searches.length, 0);
  assert.match(s.qualityStop, /目標/);
  assert.deepEqual(expectValue(fleetCheck(r.db, s.id)).issues, []);
  ledger(s, events);
});

const body = (text: string) => ({
  title: '説明会',
  summary: '参加のご案内です。',
  sections: [{heading: '参加方法', body: text}]
});
async function writing(t: TestContext, versions: string[], options: MissionInput = {}) {
  const source = '説明会は5月8日です。参加費は800円。定員は30名です。';
  const answers = {
    T1: {
      title: '説明会',
      summary: '参加案内です。',
      points: ['5月8日開催', '参加費800円', '定員30名'],
      criteria: ['日時・参加費・定員の記載']
    },
    T2: {sections: body(source).sections},
    T3: {points: ['費用と定員に注意します。']},
    T4: body(versions[0]),
    OBSERVER: {priority: 'point3', note: '未反映の定員を優先して確認します。'}
  };
  const {provider, chats} = await fakeProvider(undefined, answers);
  const complete = provider.complete.bind(provider);
  let i = 0;
  provider.complete = async req => {
    const response = await complete(req);
    return req.task === 'T4' ? {...response, text: JSON.stringify(body(versions[i++] ?? versions.at(-1)!))} : response;
  };
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const mission = '添付の内容から説明会の案内を書いてください。';
  const attachments = [{name: 'info.txt', data: Buffer.from(source + ' private-marker').toString('base64')}];
  const s = await r.wait(r.start({budget, mission, attachments, strategy: 'matrix', ...options}));
  const {events} = r.read(s.id);
  assert.equal(s.status, 'completed', expectValue(events.at(-1)).text);
  ledger(s, events);
  const trace = fleetCheck(r.db, s.id);
  assert.ok(trace);
  assert.deepEqual(trace.issues, []);
  assert.doesNotMatch(JSON.stringify(events), /private-marker/);
  assert.doesNotMatch(JSON.stringify(chats.filter(c => c.task === 'T4')), /private-marker/);
  return {r, s, events, chats};
}

async function namedDetail(t: TestContext, mission: string, draft: string, initial = body('日時に変更はありません。')) {
  const reference = '青空の輪';
  const {provider, chats} = await fakeProvider(undefined, {
    T1: {
      title: 'お知らせ',
      summary: '当日の予定です。',
      points: [reference + 'の予定を確認します。'],
      criteria: ['予定を伝えます。']
    },
    T2: {sections: body(draft).sections},
    T3: {points: ['予定を確認しました。']},
    T4: initial
  });
  const complete = provider.complete.bind(provider);
  let edits = 0;
  provider.complete = async req => {
    const result = await complete(req);
    if (req.task === 'T4' && edits++ > 0) result.text = JSON.stringify(body(reference + 'の日時に変更はありません。'));
    return result;
  };
  const r = new Runtime({dir: ':memory:', provider});
  t.after(() => r.close());
  const s = await r.wait(r.start({budget, mission, strategy: 'hierarchical', languageRoles: true}));
  const {events} = r.read(s.id);
  assert.equal(s.status, 'completed', expectValue(events.at(-1)).text);
  ledger(s, events);
  assert.equal(chats.filter(c => c.task === 'T2').length, 1);
  assert.doesNotMatch(JSON.stringify(chats.filter(c => c.task === 'OBSERVER')), /青空の輪/);
  assert.doesNotMatch(JSON.stringify(s.reports), /青空の輪/);
  return {edits, s, events, answer: r.textFiles(s.id, s.rev, s.iteration)['answer.json']};
}

test('依頼と設計と原稿のすべてにある名称が統合で落ちたときは、既存の改善枠で補います', async t => {
  const {edits, s, events, answer} = await namedDetail(
    t,
    '企画「青空の輪」の参加者向けに短いお知らせを書いてください。外部検索は不要です。',
    '青空の輪の日時に変更はありません。'
  );
  assert.equal(edits, 2);
  assert.match(answer, /青空の輪/);
  assert.deepEqual(
    s.qualityHistory?.map(x => [x.proposal.actions, x.accepted]),
    [[['point1'], true]]
  );
  assert.ok(
    events.filter(e => e.iteration > 1 && e.type === 'start').every(e => ['T4', 'T5'].includes(expectValue(e.task)))
  );
  assert.equal(s.reports.find(c => c.coverage)?.coverage?.items[0].present, true);
});

test('名称を変えない指示と名称を出さない指示を区別します', async t => {
  const request = 'Include "Blue Sky" in the notice. ';
  for (const [instruction, expected] of [
    ['Do not change the name.', true],
    ['Never shorten the title.', true],
    ['Do not mention the name.', false],
    ['Never include the title.', false],
    ['Write without disclosing the full name.', false],
    ['Do not publish "Blue Sky".', false]
  ] as const) {
    const parts = missionParts(request + instruction);
    assert.deepEqual(
      coverageTerms(parts.directive, parts.instruction),
      expected ? [['Blue Sky', true]] : [],
      instruction
    );
  }
  for (const rule of [
    '名称は変えずに使ってください。',
    '名前を変えないでください。',
    '名称を置き換えないでください。'
  ]) {
    const {edits} = await namedDetail(
      t,
      '企画「青空の輪」の名称を含めてお知らせを書いてください。' + rule,
      '青空の輪の日時に変更はありません。'
    );
    assert.equal(edits, 2, rule);
  }
});

test('別の対象の名前を伏せる指示で記載を求められた名称を失いません', () => {
  const both = '催事「緑の会」と会場「中央広場」の名称を含めてください。';
  for (const [mission, expected] of [
    [both + '会場の名称は書かないでください。', ['緑の会']],
    [both + '催事名は出さないでください。', ['中央広場']],
    [both + '名称は記載しないでください。', []],
    [both + '「緑の会」の名前は出さないでください。', ['中央広場']],
    [both + '「緑の会」は公表しないでください。', ['中央広場']],
    [both + '「緑の会」はそのまま記載してください。', ['緑の会', '中央広場']],
    ['「春風」を必ず明記。', ['春風']],
    ['催事「ＡＢＣ」の紹介を明記してください。「ABC」は公表しないでください。', []],
    ['Include "Blue Sky" in the notice. Keep "Blue Sky" confidential.', []],
    [both + '「緑の会」の公表は避けてください。', ['中央広場']],
    [both + '「緑の会」については内密にしてください。', ['中央広場']],
    [both + '「緑の会」の正式名称は出さないでください。', ['中央広場']],
    [both + '会場の正式名称は出さないでください。', ['緑の会']],
    [both + '正式名称は出さないでください。', []],
    [both + '催事と会場の名称を記載しないでください。', []],
    [both + '催事の担当者の氏名は記載しないでください。', ['緑の会', '中央広場']],
    [both + '会場の名称は非公開です。', ['緑の会']],
    [both + '会場の責任者の名前は非公開です。', ['緑の会', '中央広場']],
    [both + '催事の登録名称は書かないでください。', ['中央広場']],
    [both + '運営者の氏名は記載しないでください。', ['緑の会', '中央広場']],
    ['企画「青空の輪」を記載し、担当者「試験太郎」の氏名は書かないでください。', ['青空の輪']],
    ['Include the project "Blue Sky". Do not mention the organizer name.', ['Blue Sky']],
    ['Include the project "Blue Sky". Do not mention the project name.', []],
    ['Include the project "Blue Sky". Do not disclose its official name.', []],
    ['Include the project "Blue Sky". Never disclose the project’s full name.', []]
  ] as const) {
    const parts = missionParts(mission);
    assert.deepEqual(
      coverageTerms(parts.directive, parts.instruction).map(([term]) => term),
      expected,
      mission
    );
  }
});

test('列挙した非公開対象には短い名称ラベルや引用の直接指定も含めます', () => {
  for (const request of [
    '市民講座「春の集い」の紹介を書いてください。',
    '市民講座「春の集い」の名称を含めてください。'
  ]) {
    for (const subject of ['市民講座名', '講座名', '市民講座の名称', '「春の集い」']) {
      for (const list of ['', 'と所在地', 'や所在地', '・所在地', '、所在地', '及び所在地']) {
        for (const rule of ['は公表しないでください。', 'は公開しないでください。', 'の記載は禁止です。']) {
          const mission = request + subject + list + rule;
          const parts = missionParts(mission);
          assert.deepEqual(coverageTerms(parts.directive, parts.instruction), [], mission);
        }
      }
    }
  }
});

test('検索禁止と名称の不記載を分け、検索しない依頼でも記載対象の改善を妨げません', async t => {
  const request = '企画「青空の輪」の名称を含めてお知らせを書いてください。';
  const draft = '青空の輪の日時に変更はありません。';
  for (const mission of [
    request + '外部検索はしないでください。',
    request + 'Web 検索を行わずに作成してください。',
    request + 'ネット検索は使いません。',
    request + '専門用語は使わないでください。',
    request + '担当者の氏名は記載しないでください。',
    request + '企画の担当者の氏名は記載しないでください。',
    request + '発行元の名称は書かないでください。',
    request + '発行元の正式名称は書かないでください。',
    request + '他の氏名の仮名化を例示してください。',
    '企画「青空の輪」の名称を含めて、雨の場合の対応も記載したお知らせを書いてください。',
    '企画「青空の輪」の名称を含めて専門用語は使わないでください。',
    '企画「青空の輪」の紹介を、住所は書かずに作成してください。',
    request + 'Do not search the web.',
    'ウェブ検索せずに' + request,
    '外部検索は不要です。企画「青空の輪」の紹介を書いてください。'
  ]) {
    const {edits, s} = await namedDetail(t, mission, draft);
    assert.equal(edits, 2, mission);
    assert.equal(s.searchUsed, 0);
  }
  for (const restriction of [
    '外部検索はしないで名称は記載しないでください。',
    'Web検索をせず、企画名の掲載は不要です。',
    '企画の名称は記載しないでください。',
    '企画の名称は非公開にしてください。',
    '雨の場合の対応を含め、名称の記載は不要です。',
    '専門用語は使わずに名称を省いてください。',
    '「青空の輪」は記載しないでください。',
    'Do not search the web. Do not mention the name.'
  ]) {
    const {edits} = await namedDetail(t, request + restriction, draft);
    assert.equal(edits, 1, restriction);
  }
});

test('見出しに残った名称、例、伏せる指定、原稿にない語句で新たな編集は要求しません', async t => {
  const mission = '企画「青空の輪」の紹介を書いてください。';
  const draft = '青空の輪の日時に変更はありません。';
  for (const [request, text, initial] of [
    [mission, draft, {...body('予定に変更はありません。'), title: '青空の輪'}],
    [mission, '日時に変更はありません。'],
    ['例えば' + mission, draft],
    ['例えば、' + mission, draft],
    ['一例として、' + mission, draft],
    ['企画「青空の輪」の名称を伏せて紹介を書いてください。', draft],
    ['企画「青空の輪」の名称を出さずに紹介を書いてください。', draft],
    ['企画「青空の輪」の紹介を書いてください。企画の正式名称は出さないでください。', draft],
    ['企画「青空の輪」の紹介を書いてください。企画の名称は非公開にしてください。', draft],
    ['企画「青空の輪」の紹介を書いてください。企画名と所在地は公開しないでください。', draft],
    ['企画「青空の輪」の紹介を書いてください。「青空の輪」は公表しないでください。', draft],
    ['企画「青空の輪」の紹介を書いてください。「青空の輪」を外部に出さないでください。', draft],
    ['企画「青空の輪」の名称を秘密にして紹介してください。', draft],
    ['企画「青空の輪」の紹介を書いてください。名称は非開示です。', draft],
    ['企画「青空の輪」の紹介を書いてください。名称は公表しないでください。', draft],
    ['企画「青空の輪」の紹介を書いてください。名称は秘密扱いとします。', draft],
    ['企画「青空の輪」の紹介を書いてください。正式な名称は記載しないでください。', draft],
    ['企画「青空の輪」の名称を省いた紹介を書いてください。', draft],
    ['企画「青空の輪」の名称を記載しないで紹介を書いてください。', draft],
    ['企画「青空の輪」の紹介を書いてください。名称は記載しません。', draft],
    ['企画「青空の輪」の名称は使わないで案内を書いてください。', draft],
    ['企画「青空の輪」の案内を書いてください。名称を削除してください。', draft],
    ['企画「青空の輪」の名称をマスクして紹介を書いてください。', draft],
    ['企画「青空の輪」の名前は書かないで紹介を書いてください。', draft],
    ['企画「青空の輪」の名称は不要です。紹介を書いてください。', draft],
    ['企画「青空の輪」の名称は記載不要です。紹介を書いてください。', draft],
    ['企画「青空の輪」の名称を別の語に置き換えて紹介を書いてください。', draft],
    ['企画の紹介を書いてください。\n原文：企画「青空の輪」の案内です。', draft]
  ] as const) {
    const {edits, s} = await namedDetail(t, request, text, initial);
    assert.equal(edits, 1, request);
    assert.equal(s.qualityHistory, undefined);
  }
});

test('文書の初稿で抜けた数値を補い、前の要点と検査を維持したときだけ採用します', async t => {
  const {r, s, events, chats} = await writing(t, [
    '5月8日の開催です。',
    '5月8日です。参加費は800円です。',
    '5月8日です。参加費は800円、定員は30名です。'
  ]);
  assert.ok(s.qualityHistory);
  assert.deepEqual(
    s.qualityHistory.map(h => [h.proposal.actions, h.accepted]),
    [
      [['point2'], true],
      [['point3'], true]
    ]
  );
  assert.equal(chats.filter(c => c.task === 'T4').length, 3);
  assert.ok(
    events.filter(e => e.iteration > 1 && e.type === 'start').every(e => ['T4', 'T5'].includes(expectValue(e.task)))
  );
  const answerJson = expectValue(exportSnapshot(r.db, s.id)).files['answer.json'];
  assert.ok(typeof answerJson === 'string');
  assert.match(answerJson, /定員は30名/);
  assert.match(expectValue(s.qualityHistory.at(-1)).outcome, /3 件から 4 件/);
});

test('見送った文書の次に別の要点を試し、未採用の版を次の入力や現行の回答に混ぜません', async t => {
  const {r, s, events} = await writing(t, ['5月8日です。', '費用は800円です。', '5月8日です。定員は30名です。']);
  assert.equal(s.iteration, 3);
  assert.ok(s.qualityHistory && s.report?.metrics.tests);
  assert.deepEqual(
    s.qualityHistory.map(h => h.accepted),
    [false, true]
  );
  assert.match(r.textFiles(s.id, 1, 2)['answer.json'], /800円/);
  assert.doesNotMatch(r.textFiles(s.id, 1, 3)['answer.json'], /800円/);
  const frame = project(s.plan, events);
  assert.ok(frame.plan.improvements);
  assert.equal(frame.plan.improvements.includes('point2'), false);
  assert.deepEqual(frame.plan.improvements, ['point3']);
  assert.ok(s.report.metrics.tests[1].reverted);
  assert.ok(!s.report.metrics.tests[2].reverted);
});

test('根拠のない数値と改善のない結果が続けば、予算があっても元の版を維持します', async t => {
  const {r, s, events} = await writing(t, ['5月8日です。', '5月8日です。800円です。定員は99名です。', '5月8日です。']);
  assert.equal(s.iteration, 1);
  assert.ok(s.qualityHistory && s.qualityStop != null);
  assert.deepEqual(
    s.qualityHistory.map(h => h.accepted),
    [false, false]
  );
  assert.match(s.qualityStop, /2 回続けて/);
  assert.equal(events.filter(e => e.discardAfter).length, 2);
  assert.deepEqual(r.files(s.id, 1, 4), r.files(s.id, 1, 1));
  const answerJson = expectValue(exportSnapshot(r.db, s.id)).files['answer.json'];
  assert.ok(typeof answerJson === 'string');
  assert.doesNotMatch(answerJson, /99名/);
});

test('回数を指定した文書と追加査読を辞退した文書では新しい編集を開始しません', async t => {
  for (const options of [{iterations: 1}, {mission: '説明会の案内を書いてください。追加査読は不要です。'}]) {
    const {s, chats} = await writing(t, ['5月8日です。'], options);
    assert.equal(chats.filter(c => c.task === 'T4').length, 1);
    assert.equal(s.qualityHistory, undefined);
  }
});

test('文章の監査では許可された未反映の要点から順番を選び、原文は監査モデルに送りません', async t => {
  const {s, chats} = await writing(
    t,
    ['5月8日です。', '5月8日、定員は30名です。', '5月8日、定員は30名、参加費は800円です。'],
    {languageRoles: true}
  );
  assert.ok(s.officerNotes && s.qualityHistory);
  assert.equal(s.officerNotes.Observer.priority, 'point3');
  assert.deepEqual(
    s.qualityHistory.filter(h => h.proposal.content).map(h => h.proposal.actions),
    [['point3'], ['point2']]
  );
  const prompt = expectValue(chats.find(c => c.task === 'OBSERVER')).prompt;
  assert.match(prompt, /point2.*point3/);
  assert.doesNotMatch(prompt, /private-marker|800円|30名/);
});

test('未達項目の減少に応じて修正を続け、改善の停滞と明示上限を別々に扱います', async t => {
  for (const [remaining, iterations, expected] of [
    [[4, 3, 2, 1, 0], undefined, undefined],
    [[3, 2, 2, 2], undefined, 'stalled'],
    [[4, 3, 2, 1], 3, 'iterations']
  ] as const) {
    let n = 0;
    const r = new Runtime({
      dir: ':memory:',
      runner: async () => {
        const failures = remaining[n++];
        return Array.from({length: 4}, (_, i) => ({name: '項目 ' + i, target: 'T3', ok: i >= failures}));
      }
    });
    t.after(() => r.close());
    const s = await r.wait(r.start({budget, iterations, fault: false, strategy: 'team'}));
    assert.ok(s.observation);
    assert.equal(s.observation.stop, expected);
    assert.equal(s.iteration, iterations ?? remaining.length);
    assert.equal(s.status, expected === 'iterations' ? 'limit' : expected ? 'failed' : 'completed');
    ledger(s, r.read(s.id).events);
    assert.deepEqual(expectValue(fleetCheck(r.db, s.id)).issues, []);
  }
});
