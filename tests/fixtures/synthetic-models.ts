import assert from 'node:assert/strict';
import type {TestContext} from 'node:test';
import {taxonomy} from '../../src/fleet/taxonomy.ts';
import {openAIModels} from '../../src/models/catalog.ts';

// A few routing tests deliberately invent models with conflicting prices or
// capabilities. Give just those names a test policy, never a registered ID.
export function syntheticModels(t: TestContext, ...ids: string[]) {
  assert.ok(ids.every(id => !openAIModels.some(m => m.id === id)));
  const original = taxonomy.system2Models;
  taxonomy.system2Models = [...original, ...ids];
  t.after(() => {
    taxonomy.system2Models = original;
  });
}
