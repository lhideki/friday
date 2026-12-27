import {mkdirSync, writeFileSync} from 'node:fs';
import {dashboardAssets} from '../src/server/assets.ts';

// The server uses these same bundles in memory. Export just the public assets.
const root = new URL('../dist/', import.meta.url);
const dashboard = dashboardAssets();

function write(name: string, body: string | Uint8Array) {
  const target = new URL(name, root);
  mkdirSync(new URL('.', target), {recursive: true});
  writeFileSync(target, body);
  console.log('dist/' + name, Buffer.byteLength(body), 'bytes');
}

for (const [path, body] of dashboard) write('web' + path, body);
