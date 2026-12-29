import {z} from 'zod';

// Workers write a single inert slot. Only a validated extension may affect
// the download name. No generated name can address a path on the host.
export const artifactExtension = z.enum([
  'html',
  'svg',
  'txt',
  'md',
  'json',
  'csv',
  'tsv',
  'yaml',
  'toml',
  'xml',
  'css',
  'js',
  'ts',
  'py',
  'sh',
  'sql',
  'swift',
  'go',
  'rs',
  'java',
  'c',
  'cpp',
  'rb',
  'r',
  'tex',
  'ics'
]);

export function artifactName(extension: string) {
  return 'result.' + artifactExtension.parse(extension);
}
