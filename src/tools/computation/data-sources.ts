import {existsSync, readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parse} from 'yaml';
import {z} from 'zod';
import type {Attachment, Dataset} from '../../contracts/index.ts';
import {checksum} from '../digest.ts';
import {isTable, tableInputs} from './tabular.ts';

const name = z.string().trim().min(1).max(128);
const manifest = z.record(
  z.string().regex(/^[a-z0-9-]+$/),
  z.object({
    name,
    aliases: z.array(name).default([]),
    source: z.url({protocol: /^https$/}).optional(),
    id: name.optional(),
    target: name.optional(),
    labels: z.array(name).optional(),
    files: z.record(z.string().regex(/^[\w-]+\.(csv|tsv|json|jsonl)$/i), z.string().regex(/^[a-f0-9]{64}$/))
  })
);

// The catalog is optional and belongs to the local operator. Read it once
// per directory and pin the file digests for the lifetime of the process.
const defaultDirectory = fileURLToPath(new URL('../../../data/', import.meta.url));
let active: {directory: string; entries: z.infer<typeof manifest>} | undefined;
function library() {
  const directory = resolve(process.env.FRIDAY_DATA_DIR || defaultDirectory);
  if (active?.directory === directory) return active;
  const path = join(directory, 'catalog.yaml');
  try {
    const entries = existsSync(path) ? manifest.parse(parse(readFileSync(path, 'utf8')) ?? {}) : {};
    return (active = {directory, entries});
  } catch {
    throw Error('ローカルデータの catalog.yaml を読み込めません。形式とアクセス権を確認してください。');
  }
}

// A title by itself is ambiguous. Require a request about a dataset or
// explicit evidence from its target/labels before selecting a local input.
export function sourceFor(request: string, dataTask: boolean) {
  const text = request.normalize('NFKC');
  const mentions = (n: string) =>
    new RegExp(/^[a-z0-9]+$/i.test(n) ? '\\b' + RegExp.escape(n) + '\\b' : RegExp.escape(n), 'i').test(text);
  return Object.entries(library().entries).find(
    ([key, entry]) =>
      [key, entry.name, ...entry.aliases].some(mentions) &&
      (dataTask || (entry.target && mentions(entry.target)) || entry.labels?.some(mentions))
  )?.[0];
}

export function hasBinaryLabels(key: string | undefined) {
  const entry = key && library().entries[key];
  return !!entry && !!entry.target && entry.labels?.length === 2;
}

// Never follow a path or URL supplied in a mission. Explicit inputs
// take precedence over the local catalog, including on resume.
export function resolveTables(key: string | undefined, attachments: Attachment[], mission: string): Dataset {
  if (!key || attachments.length || tableInputs([], mission).length) {
    const files = tableInputs(attachments, mission);
    if (attachments.some(f => !isTable(f))) throw Error('表形式のファイルだけを添付してください。');
    return {name: '入力データ', files};
  }
  const {directory, entries} = library();
  if (!Object.hasOwn(entries, key))
    throw Error('未登録のデータです。表を添付するか、ローカルの登録を確認してください。');
  const entry = entries[key];
  const files = Object.entries(entry.files).map(([name, hash]) => {
    let text: string;
    try {
      text = readFileSync(join(directory, key, name), 'utf8');
    } catch {
      throw Error('登録した表を読み込めません。ファイル名とアクセス権を確認してください。');
    }
    if (checksum(text) !== hash) throw Error('ローカルデータが登録した内容と一致しません。');
    return {name, kind: 'text', text};
  });
  return {...entry, files};
}
