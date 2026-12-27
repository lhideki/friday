import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {parse, type DefaultTreeAdapterMap} from 'parse5';
import {Runtime} from '../../src/runtime/runtime.ts';
import {createDashboard} from '../../src/server/server.ts';
import {controlIds} from '../../web/dom.ts';
import {listen} from '../fixtures/http.ts';

test('管制画面で型を指定した操作部品と HTML の要素名が一致し、ID に重複がありません', () => {
  const html = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8');
  const tags = new Map<string, string>();
  function visit(node: DefaultTreeAdapterMap['node']) {
    if ('tagName' in node) {
      const id = node.attrs.find(attr => attr.name === 'id')?.value;
      if (id) {
        assert.ok(!tags.has(id), 'ID の重複 ' + id);
        tags.set(id, node.tagName);
      }
    }
    if ('childNodes' in node) node.childNodes.forEach(visit);
  }
  visit(parse(html));
  for (const [tag, ids] of Object.entries(controlIds)) {
    for (const id of ids) assert.equal(tags.get(id), tag, '#' + id);
  }
});

test('管制画面はビルドしたスクリプトと公開素材だけを配信します', async t => {
  const runtime = new Runtime({dir: ':memory:'});
  t.after(() => runtime.close());
  const url = await listen(createDashboard(runtime), t);
  const home = await fetch(url);
  assert.match(home.headers.get('content-security-policy') ?? '', /script-src 'self'/);
  assert.match(await home.text(), /src="\/app.js" type="module"/);
  for (const [path, type] of Object.entries({
    '/app.js': 'application/javascript',
    '/style.css': 'text/css',
    '/branding/friday-mark.svg': 'image/svg+xml'
  })) {
    const response = await fetch(url + path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('content-type')?.split(';')[0], type);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.ok((await response.text()).length > 0);
  }
  for (const path of [
    '/app.ts',
    '/api.ts',
    '/app.js.map',
    '/web/index.html',
    '/src/server/server.ts',
    '/config/agents.yaml',
    '/.env',
    '/.friday/runs.sqlite',
    '/package.json'
  ]) {
    const response = await fetch(url + path);
    assert.equal(response.status, 404, path);
    await response.body?.cancel();
  }
});
