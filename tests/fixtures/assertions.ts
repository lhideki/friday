import assert from 'node:assert/strict';

export function expectValue<T>(value: T | null | undefined, message?: string): T {
  assert.ok(value !== undefined && value !== null, message ?? '期待した値がありません。');
  return value;
}
