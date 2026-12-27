import {z} from 'zod';
import type {Step} from '../../contracts/index.ts';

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
