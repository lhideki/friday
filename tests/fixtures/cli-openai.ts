// Preloaded only in a disposable CLI subprocess. Never read a real credential.
import assert from 'node:assert/strict';
import {appendFileSync} from 'node:fs';
import {openAIKey} from '../../src/platform/keychain.ts';
import {replies} from './language-provider.ts';
import {generationReply, generationRequest} from './research-fixture.ts';

openAIKey.read = () => {
  assert.ok(!process.argv.includes('--mock'));
  return 'cli-fixture';
};
globalThis.fetch = async (url, init) => {
  assert.ok(init && typeof url === 'string');
  assert.equal(new Headers(init.headers).get('authorization'), 'Bearer cli-fixture');
  assert.equal(new URL(url).origin, 'https://api.openai.com');
  if (url.endsWith('/models')) return Response.json({data: [{id: 'gpt-5.4-mini'}]});
  const {task} = generationRequest(init);
  appendFileSync('calls.txt', task + '\n');
  return generationReply(url, replies[task] ?? {note: '確認しました。'}, 100, 20);
};
