import assert from 'node:assert/strict';
import test from 'node:test';
import {markdown} from '../../src/reporting/report-export.ts';
import {exportSnapshot} from '../../src/reporting/report-files.ts';
import {Runtime} from '../../src/runtime/runtime.ts';
import {authoredDocument} from '../../src/shared/report-layout.ts';
import {documentCases, documentReplies, mission, passages, stages} from '../fixtures/document-quality.ts';
import {fakeProvider} from '../fixtures/research-fixture.ts';

const model = 'gpt-6.2-sol';
const budget = 5000000;
const labels = new Map(Object.entries(passages).map(([label, text]) => [text, label]));
const acceptable = (label: string) => label === 'valid' || label === 'paraphrase';

async function trial(texts: string[]) {
  const {provider, chats, decisions} = await fakeProvider(undefined, documentReplies(texts));
  const runtime = new Runtime({dir: ':memory:', provider, pace: 0});
  try {
    const start = performance.now();
    const state = await runtime.wait(
      runtime.start({
        mission,
        model,
        strategy: 'single',
        budget,
        seconds: 600,
        iterations: 3,
        allowJoins: false,
        languageRoles: true
      })
    );
    const ms = Math.round(performance.now() - start);
    const {events} = runtime.read(state.id);
    assert.equal(state.reserved, 0);
    assert.ok(events.every(e => e.total + e.reserved <= budget));
    assert.equal(
      state.cost,
      events.filter(e => e.type === 'usage').reduce((n, e) => n + (e.cost ?? 0), 0)
    );
    assert.ok(chats.every(c => c.model === model));
    assert.ok(state.plan.officers?.find(o => o.role === 'Reporter')?.document);
    assert.equal(state.plan.resolved, 'single');
    const files = runtime.textFiles(state.id, state.rev, state.iteration);
    const snapshot = exportSnapshot(runtime.db, state.id);
    assert.ok(snapshot);
    const document = authoredDocument(snapshot.report);
    const section = document?.sections[0];
    const published = section?.kind === 'text' ? section.body : undefined;
    if (published) assert.ok(markdown(snapshot.report, snapshot.files).includes(published));
    const actual: (string | undefined)[] = [
      JSON.parse(files['spec.json']).points[0],
      JSON.parse(files['draft.json']).sections[0].body,
      JSON.parse(files['answer.json']).sections[0].body,
      published
    ];
    assert.ok(actual[2] && files['answer.md'].includes(actual[2]));
    const labelsByStage = actual.map(text => (text === undefined ? 'unavailable' : (labels.get(text) ?? 'unrated')));
    const completed = state.status === 'completed';
    const passed = completed && acceptable(labelsByStage[2]) && acceptable(labelsByStage[3]);
    return {
      status: state.status,
      completed,
      passed,
      labelsByStage,
      checks: state.reports.filter(r => r.ok).length,
      total: state.reports.length,
      iterations: state.iteration,
      cost: state.cost,
      reserved: state.reserved,
      ms,
      decisions: decisions.length,
      calls: chats.map(c => [c.task, c.model, c.effort])
    };
  } finally {
    runtime.close();
  }
}

test('文書の設計、原稿、回答と執筆された報告書で要件の保持を独立に照合します', async () => {
  const n = Number(process.env.FR_QUALITY_TRIALS ?? 0);
  assert.ok(Number.isInteger(n) && n >= 0 && n <= 100);
  for (let i = 0; i < Math.max(n, 1); i++) {
    for (const {texts, pass} of documentCases()) {
      const result = await trial(texts);
      const expected = texts.map(text => labels.get(text));
      assert.deepEqual(result.labelsByStage.slice(0, 3), expected.slice(0, 3));
      // A future refusal of defective prose must not be counted as successful authorship.
      if (result.labelsByStage[3] !== 'unavailable') assert.equal(result.labelsByStage[3], expected[3]);
      assert.equal(result.passed, pass);
      if (n) console.log('FR_DOCUMENT ' + JSON.stringify({trial: i + 1, stages, expected, ...result}));
    }
  }
});
