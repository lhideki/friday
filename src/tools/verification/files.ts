import type {Page} from 'playwright';
import type {
  ArtifactSpec,
  Capture,
  Check,
  Criterion,
  Delivery,
  Files,
  FuzzyPolicy,
  Step
} from '../../contracts/index.ts';
import {controlRatings, measureTouch, touchRating, widths} from './experience.ts';
import {captureViews, isolatedPage} from './browser.ts';
import {action, reloadAssertions, requiresReload, steps, sourceCheck} from './criteria.ts';
import {designChecks} from '../../workflows/artifact.ts';
import {parse} from 'yaml';

interface Verification {
  capture?: Capture;
  mission?: string;
  user?: boolean;
  policy?: FuzzyPolicy;
  measureControls?: FuzzyPolicy;
}

async function execute(step: Step, source: string, page?: Page) {
  const {op, id, value} = step;
  if (op === 'includes') return source.includes(value);
  if (op === 'excludes') return !source.includes(value);
  if (op === 'continue') return true;
  if (!page) return false;
  if (op === 'reload') {
    await page.reload();
    return true;
  }
  const el = page.locator(id ? '#' + id : 'body');
  if (op === 'absent') return !(await el.count()) || !(await el.isVisible());
  if (!(await el.isVisible())) return false;
  if (op === 'visible') return true;
  if (op === 'checked' || op === 'unchecked') return (await el.isChecked()) === (op === 'checked');
  if (op === 'contains' || op === 'notContains' || op === 'value') {
    const actual = await el.evaluate(
      (node, exact) =>
        node instanceof HTMLInputElement ||
        node instanceof HTMLTextAreaElement ||
        (exact && node instanceof HTMLSelectElement)
          ? node.value
          : node instanceof HTMLElement
            ? node.innerText
            : (node.textContent ?? ''),
      op === 'value'
    );
    return op === 'value' ? actual === value : (op === 'contains') === actual.includes(value);
  }
  if (op === 'click') await el.click();
  else if (op === 'fill') await el.fill(value);
  else if (op === 'select') await el.selectOption(value);
  else if (op === 'press') await el.press(value);
  else return false;
  return true;
}
async function examine(c: Criterion, source: string, page?: Page, observe?: () => Promise<void>) {
  for (const [i, s] of c.steps.entries()) {
    try {
      if (await execute(s, source, page)) {
        if (s.op === 'contains' && observe) await observe();
        continue;
      }
    } catch {}
    return i + 1;
  }
  return 0;
}

function structure(extension: string, source: string) {
  try {
    if (extension === 'html') return /<[a-z][a-z0-9:-]*(?:\s[^<>]*?)?\s*\/?>/i.test(source);
    if (extension === 'svg') return /<svg(?:\s|\/?>)/i.test(source);
    if (extension === 'json') JSON.parse(source);
    else if (extension === 'yaml') parse(source);
    return true;
  } catch {
    return false;
  }
}

export async function fileChecks(
  files: Files,
  delivery: Pick<Delivery, 'requiredLanguages' | 'interactive'>,
  signal?: AbortSignal,
  {capture, mission, user = false, policy, measureControls}: Verification = {}
) {
  const reports: Check[] = [];
  const check = (name: string, ok: unknown, target = 'T2', extra?: Partial<Check>) =>
    reports.push({name, ok: !!ok, target, ...extra});
  const spec: ArtifactSpec = JSON.parse(files['spec.json']);
  const source = files['artifact.txt'];
  const criteria = steps.parse(JSON.parse(files['criteria.json']));
  const rendered = ['html', 'svg'].includes(spec.extension);
  const preserve = !user && rendered && delivery.interactive && mission && requiresReload(mission);
  const assertions = preserve ? reloadAssertions(criteria) : undefined;
  if (!user) {
    reports.push(...designChecks(spec, delivery));
    const valid = source?.trim() && structure(spec.extension, source);
    check(
      valid
        ? '指定形式のファイルに内容があります'
        : spec.extension + ' の完成ファイル本体を提出してください。説明文だけでは検査できません。',
      valid
    );
    if (!valid && rendered) return reports;
    const missing = spec.requirements.filter(item => !criteria.some(c => c.requirement === item));
    if (missing.length) {
      for (const item of missing) check('必須の受入条件を試験に含めます(' + item + ')', false, 'T3');
      return reports;
    }
    if (delivery.interactive) {
      check(
        '主要な操作とその結果を試験に含めます',
        rendered && criteria.some(c => c.steps.some(action) && !sourceCheck(c.steps.at(-1)!)),
        rendered ? 'T3' : 'T1'
      );
      if (assertions && !assertions.size)
        check('操作後に reload を行い、次の操作の前に保持された状態を画面で検査してください', false, 'T3');
    }
    if (!rendered && criteria.some(c => c.steps.some(s => !sourceCheck(s) && s.op !== 'continue'))) {
      check('本文の検査には includes または excludes を指定してください', false, 'T3');
      return reports;
    }
  }
  async function test(page?: Page, errors: string[] = []) {
    page?.setDefaultTimeout(1100);
    const reset = async () => {
      if (page) {
        await page.evaluate(() => {
          localStorage.clear();
          sessionStorage.clear();
        });
        await page.reload();
      }
    };
    const visible = page
      ? !!(
          ((await page.locator('body').count()) && (await page.locator('body').innerText()).trim()) ||
          (await page.locator('input,svg,textarea,canvas').count())
        )
      : !!source?.trim();
    if (user) {
      check('初めて開いたときに内容を確認できます', visible);
      check(
        '対象の形式で利用できます',
        page
          ? !delivery.interactive ||
              (await page.locator('button,input,select,textarea,[tabindex],[role=button],canvas').count())
          : structure(spec.extension, source)
      );
      check('最初の利用手順から結果を確認できます', !(await examine(criteria[0], source, page)));
      if (page) await page.reload();
      check('再確認時もエラーがありません', !errors.length && !!source);
      const trials = [];
      if (page && policy)
        for (const width of widths.slice(0, policy.trials)) {
          const sample = await measureTouch(page, width);
          if (sample.minSide) trials.push(sample);
        }
      check(
        page ? '小さい画面で横にあふれません' : '利用手順があります',
        page ? await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth) : spec.contract,
        'T2',
        policy && trials.length ? {fuzzy: touchRating(policy, trials)} : undefined
      );
      return;
    }
    if (page) check('プレビューに内容が表示されます', visible);
    const languages = new Map<string, Set<string>>();
    const observe =
      page && delivery.interactive && delivery.requiredLanguages?.length
        ? async () => {
            const [lang, visible] = await page.evaluate(() => [
              document.documentElement.lang.split('-')[0],
              document.body.innerText.trim()
            ]);
            if (!visible || !delivery.requiredLanguages?.includes(lang)) return;
            const variants = languages.get(lang) ?? new Set<string>();
            variants.add(visible);
            languages.set(lang, variants);
          }
        : undefined;
    let previousPassed = true;
    let missingProof = !!assertions?.size;
    let probes: Step[] = [];
    const advice = '操作前と区別できる状態を reload 後に検査してください';
    const outcomes: Check[] = [];
    for (const [i, c] of criteria.entries()) {
      signal?.throwIfAborted();
      const chained = c.steps[0].op === 'continue';
      if (chained && !previousPassed) {
        check(c.requirement + '(前の手順が未達のため未確認です)', false, outcomes.at(-1)?.target);
        outcomes.push(reports[reports.length - 1]);
        continue;
      }
      if (i && !chained) await reset();
      // A passing assertion that was already true on a fresh page cannot
      // distinguish a saved change from a reset. Only probe read operations.
      if (page && missingProof && !chained) {
        probes = assertions?.get(c) ?? [];
        for (const probe of probes) {
          signal?.throwIfAborted();
          const initial = await execute(probe, '', page).catch(() => undefined);
          if (initial === false) {
            missingProof = false;
            break;
          }
        }
      }
      const failed = await examine(c, source, page, observe);
      previousPassed = !failed;
      const step = c.steps[failed - 1];
      const detail = failed
        ? '(手順 ' + failed + ' ' + step.op + (step.id ? ' #' + step.id : '') + ' を確認できません)'
        : '';
      const weak = failed && missingProof && probes.includes(step);
      check(c.requirement + detail + (weak ? ' ' + advice : ''), !failed, weak ? 'T3' : 'T2', {
        stepsPassed: failed ? failed - 1 : c.steps.length
      });
      outcomes.push(reports[reports.length - 1]);
    }
    if (missingProof && outcomes.every(c => c.ok)) check(advice, false, 'T3');
    if (page) {
      // Diagnostic replay is evidence about setup, never a passing grade.
      // Recheck the original requirements after the test author repairs them.
      if (!errors.length && outcomes.some((c, i) => i && !c.ok && criteria[i].steps[0].op !== 'continue')) {
        let ready = false;
        for (const [i, c] of criteria.entries()) {
          signal?.throwIfAborted();
          const result = outcomes[i];
          if (c.steps[0].op !== 'continue' && result.ok) {
            await reset();
            ready = true;
          }
          if (!ready) continue;
          ready = !(await examine(c, source, page));
          if (ready && !result.ok) {
            result.target = 'T3';
            result.name +=
              ' 前の試験から続けると成功します。必要な初期操作を追加するか先頭に continue を指定してください。';
          }
        }
      }
      if (observe)
        for (const lang of delivery.requiredLanguages!) {
          const rendered = languages.get(lang);
          const distinct = [...(rendered ?? [])].some(text =>
            [...languages].every(([code, set]) => code === lang || !set.has(text))
          );
          check('言語切替後に ' + lang + ' の表示を確認します', distinct, rendered ? 'T2' : 'T3');
        }
      await reset();
      await page.setViewportSize({width: 1024, height: 700});
      await captureViews(page, capture);
      await page.setViewportSize({width: 320, height: 700});
      check(
        '画面幅320pxで横にあふれません',
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
      );
      if (measureControls) await controlRatings(page, measureControls, reports);
      check('確認中に実行エラーが発生しません', !errors.length);
    }
  }
  if (rendered)
    await isolatedPage(files, signal, test, error => {
      check('プレビューの検査が完了しませんでした(' + error.name + ')', false);
    });
  else await test();
  return reports;
}
