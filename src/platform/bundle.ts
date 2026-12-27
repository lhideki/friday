import {buildSync} from 'esbuild';
import {fileURLToPath} from 'node:url';

/** Build a standalone browser entry without writing sources or maps to the server's public routes. */
export function bundleBrowser(entry: URL, format: 'esm' | 'iife') {
  const result = buildSync({
    entryPoints: [fileURLToPath(entry)],
    bundle: true,
    write: false,
    platform: 'browser',
    format,
    target: 'es2022',
    minify: format === 'iife',
    legalComments: 'inline'
  });
  return result.outputFiles[0].text;
}
