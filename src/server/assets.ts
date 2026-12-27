import {readFileSync} from 'node:fs';
import {bundleBrowser} from '../platform/bundle.ts';

const publicFiles = [
  'index.html',
  'style.css',
  'branding/friday-mark.svg',
  'branding/friday-logo-dark.svg',
  'branding/friday-running.svg'
];

// Serve only public assets. TypeScript sources and configuration never become HTTP routes.
export function dashboardAssets() {
  const root = new URL('../../web/', import.meta.url);
  const assets = new Map<string, Buffer>();
  for (const name of publicFiles) assets.set('/' + name, readFileSync(new URL(name, root)));
  const bundle = bundleBrowser(new URL('app.ts', root), 'esm');
  assets.set('/app.js', Buffer.from(bundle));
  return assets;
}
