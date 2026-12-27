import type {Prices} from '../contracts/index.ts';

// Never reuse the authenticated API client or accept a destination from a model.
const docs = 'https://developers.openai.com/api/docs/';
export async function readModelDocs(path: string) {
  const response = await fetch(docs + path, {redirect: 'error', signal: AbortSignal.timeout(12000)});
  if (!response.ok) throw Error(path + ' の取得に失敗しました (HTTP ' + response.status + ')。');
  const text = await response.text();
  if (text.length > 1_000_000) throw Error(path + ' のサイズが想定を超えています。');
  return text.replaceAll('\r\n', '\n');
}

const cells = (line: string) =>
  line
    .slice(1, -1)
    .split('|')
    .map(c => c.trim());

function price(raw: string, id: string) {
  const n = Number(raw?.slice(1));
  if (!/^\$\d+(?:\.\d+)?$/.test(raw) || !Number.isFinite(n) || n <= 0)
    throw Error(id + ' の標準単価を確認できません。');
  return n;
}

// The Standard section contains both a short/long table and a single-rate
// table. Select by column headings, never by model family or column index.
export function standardPrices(text: string, wanted: Set<string>) {
  const parts = text.split(/^### Standard pricing data[ \t]*$/m);
  if (parts.length !== 2 || !/Prices per 1M tokens\./.test(parts[0]))
    throw Error('公式料金表の標準料金または単位を確認できません。');
  const result = new Map<string, Prices>();
  let header: string[] = [];
  for (const line of parts[1].split(/^#{1,3} /m)[0].split('\n')) {
    if (!line.startsWith('|') || !line.endsWith('|')) {
      header = [];
      continue;
    }
    const row = cells(line);
    if (row[0] === 'Model') {
      header = row;
      continue;
    }
    const id = row[0].replace(/ \(<272K context length\)$/, '');
    if (!wanted.has(id)) continue;
    if (result.has(id) || row.length !== header.length || new Set(header).size !== header.length)
      throw Error(id + ' の標準単価を一意に特定できません。');
    const column = (name: string) => row[header.indexOf(name)];
    const short = header.includes('Short context input');
    const write = column('Short context 30m write');
    result.set(id, {
      input: price(column(short ? 'Short context input' : 'Input'), id),
      output: price(column(short ? 'Short context output' : 'Output'), id),
      cached: price(column(short ? 'Short context cached input' : 'Cached input'), id),
      ...(short && write !== '-' ? {write: price(write, id)} : {})
    });
  }
  for (const id of wanted) if (!result.has(id)) throw Error(id + ' が公式の標準料金表にありません。');
  return result;
}

export function modelLimits(text: string, id: string) {
  const ids = [...text.matchAll(/^Model ID: \x60([^\x60]+)\x60$/gm)];
  const details = text.split(/^## Model details$/m);
  if (ids.length !== 1 || ids[0][1] !== id || details.length !== 2)
    throw Error(id + ' の公式モデル資料を確認できません。');
  const lines = details[1].split(/^## /m)[0].split('\n');
  function tokens(label: string) {
    const rows = lines.filter(line => line.endsWith(' ' + label));
    const raw = rows[0]?.slice(2, -label.length - 1);
    if (rows.length !== 1 || !rows[0].startsWith('- ') || !/^(?:\d{1,3}(?:,\d{3})+|\d+)$/.test(raw))
      throw Error(id + ' のトークン上限を確認できません。');
    return Number(raw.replaceAll(',', ''));
  }
  return {context: tokens('context window'), outputLimit: tokens('max output tokens')};
}
