import {z} from 'zod';
import config from '../../config/openai.json' with {type: 'json'};
import type {Catalog, Model, Provider, Send} from '../contracts/index.ts';
import {levels, systemsFor} from './effort.ts';

const id = z.string().regex(/^[\w.-]+$/);
const limits = z.strictObject({
  context: z.int().positive(),
  outputLimit: z.int().positive(),
  effort: z.enum(levels),
  inputs: z.array(z.enum(['text', 'image', 'pdf'])).min(1),
  outputs: z.array(z.literal('text')).min(1),
  tools: z.boolean(),
  structured: z.boolean()
});
const schema = z.strictObject({
  version: id,
  reference: z.url({protocol: /^https$/}),
  defaults: limits,
  profiles: z.record(
    id,
    z.strictObject({
      quality: z.int().min(1).max(3),
      maxEffort: z.enum(levels),
      skills: z.array(id).min(1)
    })
  ),
  models: z
    .array(
      limits.partial().extend({
        id,
        profile: id,
        input: z.number().positive(),
        output: z.number().positive(),
        cached: z.number().nonnegative().optional(),
        write: z.number().nonnegative().optional(),
        audio: z.boolean().optional(),
        decisions: z.boolean().optional(),
        webSearch: z.boolean().optional()
      })
    )
    .min(1)
});

export type OpenAIConfig = z.infer<typeof schema>;

// A malformed price or effort range must fail before discovery and pricing.
export function readOpenAICatalog(raw: unknown) {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = [...issue.path, ...(issue.code === 'unrecognized_keys' ? issue.keys : [])];
    throw Error('openai.json ' + path.join('.') + '　設定項目と値を確認してください');
  }
  const {version, reference, defaults, profiles, models} = result.data;
  const seen = new Set<string>();
  const entries = models.map((m): Model => {
    const path = 'openai.json models.' + m.id;
    if (seen.has(m.id)) throw Error(path + '　モデル ID が重複しています');
    seen.add(m.id);
    if (!Object.hasOwn(profiles, m.profile)) throw Error(path + '.profile　参照先がありません ' + m.profile);
    const {maxEffort, ...profile} = profiles[m.profile];
    const settings = {...defaults, ...m};
    if (settings.outputLimit > settings.context) throw Error(path + '.outputLimit　コンテキスト長を超えています');
    const efforts = levels.slice(levels.indexOf(settings.effort), levels.indexOf(maxEffort) + 1);
    if (!efforts.length) throw Error(path + '.effort　プロファイルの上限を超えています');
    return {
      ...profile,
      ...settings,
      inputs: [...settings.inputs, ...(m.audio ? ['audio'] : [])],
      reference: reference + m.id,
      efforts,
      systems: systemsFor(m)
    };
  });
  return {version, models: entries};
}

export const {version: openAIVersion, models: openAIModels} = readOpenAICatalog(config);

function category(id: string) {
  if (/(-\d{4}-\d\d-\d\d)$/.test(id)) return '日付付きスナップショット';
  if (/audio|realtime|tts|whisper|transcrib/.test(id)) return '音声・リアルタイム';
  if (/image|dall-e|sora/.test(id)) return '画像・動画生成';
  if (/embedding|moderation/.test(id)) return '埋め込み・モデレーション';
  if (/healthcare|search|codex|deep-research|-pro$/.test(id)) return '専用用途・別 API';
  if (['gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'gpt-4o-mini', 'gpt-5.1', 'gpt-5.4-nano'].includes(id)) return '非推奨';
  return '単価または対応機能が未確認';
}

async function discover(send: Send) {
  const ids = new Set<string>();
  const signal = AbortSignal.timeout(10000);
  let after = '';
  for (let page = 0; page < 100; page++) {
    const res = await send('/models' + (after ? '?after=' + encodeURIComponent(after) : ''), {signal});
    if (!res.ok) throw Error('HTTP ' + res.status);
    const data = await res.json();
    if (!Array.isArray(data.data)) throw Error('invalid');
    for (const m of data.data) {
      if (!m || typeof m.id !== 'string' || !m.id) throw Error('invalid');
      ids.add(m.id);
    }
    if (!data.has_more) return ids;
    const last = data.last_id || data.data.at(-1)?.id;
    if (!last || last === after) break;
    after = last;
  }
  throw Error('pagination');
}

// Discovery metadata is deliberately kept separate from API credentials.
export function availability(provider: Provider, send: Send) {
  const base = provider.catalog;
  let pending: Promise<Catalog> | null | undefined;
  async function update() {
    try {
      const ids = await discover(send);
      const models = base.models.filter(m => ids.has(m.id));
      const excluded = base.models.filter(m => !ids.has(m.id)).map(m => m.id);
      const groups: Record<string, number> = {};
      for (const id of ids)
        if (!models.some(m => m.id === id)) {
          const label = category(id);
          groups[label] = (groups[label] || 0) + 1;
        }
      provider.catalog = {
        ...base,
        models,
        discovery: {
          count: ids.size,
          checkedAt: Date.now(),
          groups,
          excluded,
          error: models.length ? '' : '利用可能な登録モデルがありません'
        }
      };
    } catch (err) {
      const detail = err instanceof Error && /^HTTP \d{3}$/.test(err.message) ? ' ' + err.message : '';
      provider.catalog = {
        ...base,
        models: [],
        discovery: {
          checkedAt: Date.now(),
          error: 'モデル一覧を取得できません' + detail + '。キーと接続を確認してください'
        }
      };
    }
    return provider.catalog;
  }
  provider.refresh = async (force = false) => {
    const d = provider.catalog.discovery;
    if (!force && d && Date.now() - d.checkedAt < (d.error ? 30000 : 600000)) return provider.catalog;
    pending ??= update().finally(() => {
      pending = null;
    });
    return pending;
  };
  return provider.refresh();
}
