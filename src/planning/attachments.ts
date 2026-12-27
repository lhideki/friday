import {extname} from 'node:path';
import type {Attachment, FileInfo} from '../contracts/index.ts';
import {missionLimit} from './mission.ts';

const binary: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  pdf: 'application/pdf'
};
const textExtensions = [
  'txt',
  'md',
  'markdown',
  'csv',
  'tsv',
  'json',
  'jsonl',
  'yaml',
  'yml',
  'xml',
  'html',
  'css',
  'js',
  'ts',
  'py',
  'sql',
  'log'
];
export const attachmentLimits = {
  count: 5,
  bytes: 8 * 1024 * 1024,
  textBytes: 64 * 1024,
  extensions: [...Object.keys(binary), ...textExtensions]
};
export const maxBodyBytes = Math.ceil(attachmentLimits.bytes / 3) * 4 + 32768 + 6 * missionLimit;

export function clean(text: string) {
  const masked = text.replace(/\b(?:sk-|Bearer\s+)\S+/gi, '[REDACTED]');
  return masked.includes('@') ? masked.replace(/(?<![\w.+-])[\w.+-]+@[\w.-]+\.[a-z]+/gi, '[EMAIL]') : masked;
}

// Only accept inline content. No path, URL, or client-supplied MIME type is resolved.
export function prepareAttachments(files: unknown = []): Attachment[] {
  if (!Array.isArray(files) || files.length > attachmentLimits.count) throw Error('添付は5件までです');
  const uploads: unknown[] = files;
  const pair =
    uploads.length === 2 &&
    uploads.every(
      f =>
        f && typeof f === 'object' && 'name' in f && typeof f.name === 'string' && /\.(csv|tsv|jsonl?)$/i.test(f.name)
    );
  let total = 0,
    textTotal = 0;
  return uploads.map(file => {
    if (
      !file ||
      typeof file !== 'object' ||
      !('name' in file) ||
      typeof file.name !== 'string' ||
      !file.name.trim() ||
      file.name.length > 180 ||
      /[\\/\u0000-\u001f\u007f]/.test(file.name) ||
      /^\.env(?:\.|$)/i.test(file.name)
    )
      throw Error('添付ファイル名が不正です');
    const ext = extname(file.name).slice(1).toLowerCase();
    if (!attachmentLimits.extensions.includes(ext)) throw Error('未対応の添付形式です');
    const data = 'data' in file ? file.data : undefined;
    if (typeof data !== 'string' || !data || data.length % 4 || data.length > maxBodyBytes)
      throw Error('添付ファイルが空か形式が不正です');
    const bytes = Buffer.from(data, 'base64');
    if (bytes.toString('base64') !== data) throw Error('添付データが不正です');
    const size = bytes.length;
    total += size;
    if (total > attachmentLimits.bytes) throw Error('添付は合計8 MiBまでです');
    const name = clean(file.name);
    if (textExtensions.includes(ext)) {
      textTotal += size;
      if ((pair ? size : textTotal) > attachmentLimits.textBytes)
        throw Error('テキストは合計64 KiBまでです。表2件の場合は各64 KiBまでです。');
      let text;
      try {
        text = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
      } catch {}
      if (!text?.trim() || /[\u0000-\u0008\u000b\u000e-\u001f]/.test(text))
        throw Error('テキストは空でない UTF-8 で指定してください');
      text = clean(text);
      return {name, kind: 'text', size, text, inputTokens: Buffer.byteLength(JSON.stringify(text))};
    }
    const mime = binary[ext];
    const valid =
      mime === 'image/png'
        ? bytes.length >= 45 &&
          bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
          bytes.toString('latin1', 12, 16) === 'IHDR' &&
          bytes.subarray(-8, -4).toString('latin1') === 'IEND'
        : mime === 'image/jpeg'
          ? bytes.length > 10 &&
            bytes.subarray(0, 3).toString('hex') === 'ffd8ff' &&
            bytes.subarray(-2).toString('hex') === 'ffd9'
          : mime === 'image/webp'
            ? bytes.length >= 20 &&
              bytes.toString('latin1', 0, 4) === 'RIFF' &&
              bytes.toString('latin1', 8, 15) === 'WEBPVP8'
            : bytes.toString('latin1', 0, 5) === '%PDF-' && bytes.subarray(-1024).includes('%%EOF');
    if (!valid) throw Error('添付の拡張子とファイル形式を確認してください');
    const kind = ext === 'pdf' ? 'pdf' : 'image';
    // Planning allowances, not a token count guaranteed by the provider.
    const inputTokens = kind === 'image' ? 2048 : 16384 + Math.ceil(size / 32);
    return {name, kind, mime, size, data, inputTokens};
  });
}

export function metadata(files: FileInfo[]) {
  return files.map(({name, kind, size, inputTokens}) => ({name, kind, size, inputTokens}));
}

export function forTask(id: string, files: Attachment[], useSource = false) {
  if (id === 'T1' || (id === 'T2' && useSource)) return files;
  if (id === 'T2') return files.filter(f => f.kind === 'image');
  return [];
}

export function inputRequirements(files: FileInfo[]) {
  return {
    requiredInputs: [...new Set(files.map(f => f.kind))],
    attachmentTokens: files.reduce((sum, f) => sum + f.inputTokens + Buffer.byteLength(f.name) + 64, 0)
  };
}
