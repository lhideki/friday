import {z} from 'zod';
import type {Criterion, Step} from '../../contracts/index.ts';
import {missionParts} from '../../planning/mission.ts';

// Tests are data. Never evaluate generated assertions as scripts, URLs,
// file paths, selectors or Playwright instructions.
export const operations = [
  'includes',
  'excludes',
  'contains',
  'notContains',
  'checked',
  'unchecked',
  'value',
  'visible',
  'absent',
  'fill',
  'click',
  'press',
  'select',
  'continue',
  'reload'
] as const;
export const action = (s: Step) => ['fill', 'click', 'press', 'select'].includes(s.op);
export const sourceCheck = (s: Step) => s.op === 'includes' || s.op === 'excludes';
const expectation = (s: Step) =>
  sourceCheck(s) || ['contains', 'notContains', 'checked', 'unchecked', 'value', 'visible', 'absent'].includes(s.op);

// A generic save or export request need not imply browser persistence.
// Consider only explicit instructions, never quoted text or source data.
export function requiresReload(mission: string) {
  const instruction = missionParts(mission).instruction;
  const japanese =
    /(?:再読(?:み)?込(?:み|んで|む)?|リロード)(?:(?:時|後|した後|の後)(?:も|に|は|、)|(?:して)?も)、?[^。!?！？、,;\n]{0,40}?(?:(?:保持|維持|復元)(?!ボタン|データ|先)|保存(?=する|して|され)|引き継|残(?:る|す|して)|消えない)/g;
  const english =
    /\b(?:persist\w*|retain\w*|preserv(?:e[sd]?|ing)|keep(?:s|ing)?|surviv(?:e[sd]?|ing))\b[^.!?;\n]{0,60}?\b(?:across|after|through|on)\b[^.!?;\n]{0,24}?\b(?:reload|refresh)\w*\b/gi;
  // Negation must apply to the requested operation. Independent limits on
  // searches, sharing or extra reviews often occur in the same sentence.
  for (const match of instruction.matchAll(japanese)) {
    const after = instruction.slice(match.index + match[0].length, match.index + match[0].length + 24);
    if (/(?:初期(?:値|状態)|既定値|デフォルト)(?:に|へ)復元/.test(match[0])) continue;
    if (/(?:例え|たとえ)[^。、「」\n]{0,12}$/.test(instruction.slice(Math.max(0, match.index - 16), match.index)))
      continue;
    if (
      /^(?:する|される)?(?:こと|必要)?(?:は|が|を)?(?:不要|しない|しなく|しません|されない|されません|禁止|省略|なくて|ない|ありません|せず|してはいけ)/.test(
        after
      )
    )
      continue;
    return true;
  }
  for (const match of instruction.matchAll(english)) {
    const before = instruction.slice(Math.max(0, match.index - 48), match.index);
    const after = instruction.slice(match.index + match[0].length).trimStart();
    if (
      /\b(?:not|without|never|no|avoid|unless|\w+n['’]t)\s+(?:(?:to|ever|need|automatically)\s+){0,2}$/i.test(before) ||
      /^(?:is|are|will be|should be|must be)\s+(?:optional|unnecessary|forbidden|prohibited)\b/i.test(after) ||
      /^(?:(?:is|are)(?:\s+not|n['’]t)|(?:will|should|must) not be)\s+(?:required|needed|necessary|mandatory|allowed|permitted|a requirement)\b/i.test(
        after
      )
    )
      continue;
    return true;
  }
  return false;
}

export function reloadAssertions(criteria: Criterion[]) {
  const assertions = new Map<Criterion, Step[]>();
  let start = criteria[0];
  let changed = false;
  let reloaded = false;
  for (const criterion of criteria) {
    // Match the runner's storage reset between independent tests.
    if (criterion.steps[0]?.op !== 'continue') {
      start = criterion;
      changed = reloaded = false;
    }
    for (const step of criterion.steps) {
      if (action(step)) {
        changed = true;
        reloaded = false;
      } else if (step.op === 'reload') reloaded = changed;
      else if (reloaded && expectation(step) && !sourceCheck(step)) {
        const checks = assertions.get(start) ?? [];
        checks.push(step);
        assertions.set(start, checks);
      }
    }
  }
  return assertions;
}

const step = z
  .strictObject({
    op: z.enum(operations),
    id: z.string().regex(/^(?:[A-Za-z][A-Za-z0-9_-]{0,63})?$/),
    value: z
      .string()
      .max(240)
      .regex(/^[^\0]*$/)
  })
  .refine(s => {
    if (sourceCheck(s)) return !s.id && !!s.value.trim();
    if (s.op === 'continue' || s.op === 'reload') return !s.id && !s.value;
    if (s.op === 'contains' || s.op === 'notContains') return !!s.value.trim();
    if (!s.id) return false;
    if (s.op === 'press')
      return ['Enter', 'Escape', 'Space', 'Tab', 'Backspace', 'ArrowUp', 'ArrowDown'].includes(s.value);
    return !['visible', 'absent', 'click', 'checked', 'unchecked'].includes(s.op) || !s.value;
  });

export const steps = z
  .array(
    z.strictObject({
      requirement: z.string().trim().min(1).max(160),
      steps: z.array(step).min(1).max(12)
    })
  )
  .min(1)
  .max(8)
  .refine(criteria =>
    criteria.every(
      (c, i) => expectation(c.steps.at(-1)!) && c.steps.every((s, j) => s.op !== 'continue' || (i > 0 && j === 0))
    )
  );
