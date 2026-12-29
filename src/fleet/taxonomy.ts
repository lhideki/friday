import type {Catalog, Classification, Features, Plan, Registry} from '../contracts/index.ts';
import {
  requestedOperations,
  missionParts,
  purposeOf,
  requestedProduct,
  requiresExternal,
  useBrief
} from '../planning/mission.ts';
import {configureRoles, roleLabel} from '../shared/roles.ts';
import {loadRegistry} from './registry.ts';

export const taxonomy = loadRegistry();
configureRoles(taxonomy.roles);
const normalize = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s_-]/g, '');
const terms = new Map<string, string>();
for (const [id, concept] of Object.entries(taxonomy.concepts)) {
  for (const word of [concept.name, ...(concept.aliases ?? [])]) {
    const key = normalize(word);
    if (terms.has(key) && terms.get(key) !== id) throw Error('分類語彙の重複 ' + word);
    terms.set(key, id);
  }
}

export function modelPolicy(cap: string, context?: string) {
  const rule = taxonomy.routing[cap];
  if (!rule) return {};
  const focus = context ? rule.focus + '、' + context : rule.focus;
  return {skill: rule.skill, preferredEffort: rule.effort, focus};
}

// Discovery and persisted catalogs also contain prices for past assignments.
// Apply this rule only when choosing a generator. Decisions keep their own pool.
export function generationModels(catalog: Catalog) {
  if (!catalog.live) return catalog.models;
  return catalog.models.filter(m => !m.decisionOnly && taxonomy.system2Models.includes(m.id));
}

export const noGenerationModels = 'このキーで利用できる System 2 の生成モデルがありません。';

// A saved assignment is still valid for the work already approved. It is
// neither a new candidate nor permission to replace it during a replan.
export function hasLegacyAssignment({catalog, tasks}: Pick<Plan, 'catalog' | 'tasks'>) {
  if (!catalog.live) return false;
  const current = generationModels(catalog);
  return tasks.some(t => t.quality && t.model && !current.some(m => m.id === t.model));
}

// Only the intersection with this key's catalog can be selected. Offline
// scripts and catalogs without these models keep their capability defaults.
export function rolePolicy(catalog: Catalog, role?: string, cap?: string) {
  const {roles, effort, models} = taxonomy.roleDefaults;
  if (!catalog.live || !role) return;
  // A single executor still plans and integrates. Inherit the policy of the
  // specialist for this capability only, without granting roles or access.
  const delegated =
    role === 'Generalist' &&
    cap &&
    Object.values(taxonomy.agents).some(
      a => roles.includes(a.role) && a.skills.some(skill => conceptId(skill) === cap)
    );
  if (!roles.includes(role) && !delegated) return;
  const available = models.filter(id => catalog.models.some(m => m.id === id && !m.decisionOnly));
  return available.length ? {effort, models: available} : undefined;
}

export function conceptId(label: string) {
  return Object.hasOwn(taxonomy.concepts, label) ? label : terms.get(normalize(label));
}

if (import.meta.main) {
  const size = (key: keyof Registry) => Object.keys(taxonomy[key]).length;
  console.log(
    'Taxonomy v' + taxonomy.version,
    '参照チェック合格　組織構造',
    size('structures'),
    '役割',
    size('roles'),
    '通信経路',
    size('topologies'),
    '協調方法',
    size('protocols'),
    '実行者',
    size('agents')
  );
}

function ancestry(id: string): string[] {
  const path: string[] = [];
  while (id) {
    if (path.includes(id) || !taxonomy.concepts[id]) throw Error('分類の親子関係が不正です ' + id);
    path.unshift(id);
    id = taxonomy.concepts[id].parent ?? '';
  }
  return path;
}

// Explicit headcount takes precedence. Without one, assign distinct requested
// perspectives first and use the taxonomy order for any remaining slots.
function researchAssignment(instruction: string) {
  const profile = taxonomy.instances.researcher;
  const asked = instruction.match(
    /(?:researcher|調査員|調査担当|リサーチャー)(?:を|は|が|の|×)?([0-9]+|[一二三四五六七八九十]+)(?:人|名|体|個体|つ)?|([0-9]+|[一二三四五六七八九十]+)(?:人|名|体|個体|つ)(?:の)?(?:researcher|調査員|調査担当|リサーチャー|観点|視点|切り口)/
  );
  const count = asked?.[1] ?? asked?.[2];
  const parallel = /複数(?:の)?(?:観点|視点|調査|researcher)|観点別|分担して調査|並(?:列|行)(?:して|で|に)?調査/.test(
    instruction
  );
  const requested = profile.perspectives.filter(p => p.cues.some(c => instruction.includes(normalize(c))));
  const researchers = count
    ? (({一: 1, 二: 2, 三: 3} as Record<string, number>)[count] ?? Number(count))
    : Math.min(profile.max, Math.max(profile.min, parallel ? 2 : 1, requested.length));
  const selected = [...new Set([...requested, ...profile.perspectives])].slice(0, researchers);
  const perspectives =
    researchers === 1 && requested.length !== 1
      ? ['要点と根拠']
      : profile.perspectives.filter(p => selected.includes(p)).map(p => p.name);
  return {researchers, perspectives};
}

// "調査結果を要約" describes supplied material. Only an affirmative request
// to investigate a method authorizes a search, even without the word Web.
function investigateMethods(instruction: string, raw: string) {
  return (
    /(?:手法|方法|アプローチ|先行研究|関連研究|既存技術|参考文献|関連論文)(?:について(?:も|は)?|に関する|の|を|も|は)?(?:調べ、|(?:調べて|調査|リサーチ)(?:(?:を|も)?(?:お願い|して(?!はいけ|はなら)|し、|し[てた]から|せよ|実施して|行って|下さい|ください)|[。、.!！]|$))/.test(
      instruction
    ) ||
    /(?:^|[.!?]\s*|\b(?:also|and|please|then|can you|could you)\s+)(?:research|investigate|survey|look up)\s+(?:[\w-]+\s+){0,5}(?:methods?|techniques?|approaches|prior (?:work|research)|literature)\b/i.test(
      raw
    )
  );
}

// Match complete English words ("app" in "happy" and "plan" in "planet"
// are not instructions). Japanese terms do not require word separators.
const vocabulary = Object.entries(taxonomy.concepts).flatMap(([id, c]) =>
  [c.name, ...(c.aliases ?? [])].map(word => {
    const key = normalize(word);
    const latin = /^[a-z][a-z0-9]*$/.test(key);
    const pattern = latin
      ? new RegExp(
          '\\b' +
            word
              .trim()
              .split(/[\s_-]+/)
              .map(RegExp.escape)
              .join('[\\s_-]*') +
            '\\b',
          'i'
        )
      : null;
    return {id, match: (raw: string, compact: string) => (pattern ? pattern.test(raw) : compact.includes(key))};
  })
);

export function classifyMission(mission: string, proposal: Features = {}, referenceText = ''): Classification {
  const parts = missionParts(mission);
  const instruction = normalize(parts.instruction);
  const brief =
    useBrief(parts.instruction) &&
    !/要約|まとめて|翻訳|推敲|比較|レビュー|解説|説明|抽出|集計|変換|summari[sz]e|translate|review/i.test(
      parts.instruction
    );
  const request = [parts.subject, parts.instruction, brief ? referenceText : '']
    .filter(Boolean)
    .join('\n')
    .normalize('NFKC');
  const text = normalize(request);
  const matches = new Set(vocabulary.filter(t => t.match(request, text)).map(t => t.id));
  const has = (id: string) => matches.has(id);
  const purpose = purposeOf(request, has);
  const {artifactRequested, documentRequested} = requestedProduct(request, has, purpose);
  const external = requiresExternal(parts.instruction);
  // Only the mission can request public evidence. Attachments and model
  // suggestions must never grant permission to search.
  const noWeb =
    /(?:(?:web|ウェブ|ネット|外部)(?:で)?(?:検索|調査|アクセス|通信)|researcher|調査担当|調査|リサーチ)(?:は|を|に)?(?:しない|せず|不要|なし|禁止|使わず|行わず|使わない|行わない|含めない)|オフライン|(?:添付|手元)(?:の)?(?:資料|ファイル)?(?:だけ|のみ)|(?:without|no)websearch|donotsearchtheweb|(?:donot|don.t|never)(?:browse|search|usetheweb)|検索(?:しない|不要|せず|を行わず|.{0,8}(?:てはいけま|しないで|せずに|使いません))|外部(?:資料|情報|サイト)(?:を|は)?(?:使わず|参照せず|不要)/.test(
      instruction
    );
  const searchFeature =
    /(?:web|ウェブ|ネット|外部)検索(?:の?機能|を(?:追加|実装|搭載)|付き|できるアプリ)|(?:websearch|searchtheweb)(?:feature|functionality)/.test(
      instruction
    );
  const evidence =
    /(?:web|ウェブ|ネット)(?:で|上で)(?:調べ|検索|調査)|(?:公式(?:資料|仕様|ドキュメント|サイト)|一次資料|公開情報|最新の?(?:仕様|動向|事例|規格|価格|料金)|競合(?:製品|サービス|ツール|アプリ)|他社製品).{0,24}(?:確認|比較|照合|参照|調査|調べ|参考に)|出典(?:を明記|を付け|付き)|(?:researcher|調査担当|リサーチャー).{0,10}(?:参加|加え|含め|依頼)/.test(
      instruction
    );
  const aboutSearch =
    /(?:web|ウェブ|ネット|外部)検索(?:とは|の|という|と.{1,30}(?:比較|違い|異な)|が(?:必要|不要|有効|可能|使える|できる)|は(?:必要|不要|有効|可能|どの|なぜ|いつ)|について|を(?:説明|テーマ|題材|比較|紹介|解説)|(?:を)?(?:する方法|するには|するとは|したいとき|したい場合|はどう)|の仕方|は何)|(?:explain|whatis|whyis|howdoes|describe|define)(?:a|the)?websearch/.test(
      instruction
    ) ||
    (/\b(?:explain|compare|describe|define|about|discuss|what|why|how)\b.{0,40}\bweb search\b/i.test(
      parts.instruction
    ) &&
      !/\b(?:use|using|via|with|perform|run|do)\s+(?:a\s+)?web search\b/i.test(parts.instruction));
  const restricted =
    noWeb ||
    /(?:調査|リサーチ|検索)(?:は|を|も)?(?:控え|しなくて|依頼しない|行いません|しません|なし|不要|禁止)|(?:添付|手元|提供|指定)(?:した|された|の)?(?:データ|資料|ファイル)(?:だけ|のみ)|(?:donot|don.t|never|without|no)(?:research|investigat|browsing)|offlineonly/.test(
      instruction
    ) ||
    /(?:検索|調査|調べ)(?:は|を|も)?(?:禁止|不要|しない|せず|し?ては(?:いけ|なら))|(?:donot|don.t|never)(?:browse|search|research)/.test(
      normalize(parts.source)
    );
  const methods = investigateMethods(instruction, parts.instruction);
  const webSearch =
    !restricted &&
    !searchFeature &&
    !aboutSearch &&
    (evidence ||
      methods ||
      /(?:lookuponline|searchonline|browsetheweb|cite(?:your)?sources|checkofficial(?:documentation|sources))/.test(
        instruction
      ) ||
      vocabulary.some(t => t.id === 'cap.search' && t.match(parts.instruction, instruction)) ||
      /(?:最新|出典|公式資料|一次資料|公開情報|researcher|調査員|調査担当).{0,36}(?:調査|調べ|検索|リサーチ)|(?:調査|調べ|検索).{0,36}(?:出典|一次資料|公式資料|web上)/.test(
        instruction
      ));
  const researchReason = restricted
    ? '外部調査を行わない指定を優先します。'
    : searchFeature
      ? '検索機能の開発を求める命題です。'
      : webSearch && methods
        ? '手法の調査が指定されたため、Researcher が公開資料で手法の根拠と検証条件を確認します。'
        : webSearch
          ? evidence
            ? '公開情報の確認や比較が必要なため、Researcher を編成します。'
            : '命題に外部調査の指定があります。'
          : '外部資料の確認を求める指定はありません。';
  const {researchers, perspectives} = webSearch ? researchAssignment(instruction) : {researchers: 0, perspectives: []};
  const studyOnly =
    !artifactRequested && !documentRequested && purpose === 'answer' && (webSearch || has('mission.study'));
  const category = ancestry(
    artifactRequested
      ? has('mission.web')
        ? 'mission.web'
        : 'mission.dev'
      : studyOnly || (purpose === 'compare' && !has('mission.document'))
        ? 'mission.study'
        : documentRequested
          ? 'mission.document'
          : 'mission.general'
  );
  const work = category.includes('mission.dev') ? 'develop' : category[category.length - 1].split('.')[1];

  // Parallel implementation under one lead alone does not require a swarm.
  const discussing =
    ((!artifactRequested && (purpose !== 'answer' || documentRequested)) ||
      /とは|について|の違い|の(?:仕組み|比較|定義|意味|特徴|例|手順|課題)|を(?:説明|解説|比較)|\b(?:compare|explain|what is|difference)\b/i.test(
        request
      )) &&
    !/(?:型|組織|エージェント|スウォーム|チーム|部門|担当|部署)で(?:実行|編成|進め|作成|調査|要件を整理)|独立して|分担して|相互(?:評価|レビュー)|対等な担当|並行して調査/.test(
      text
    );
  // Distinguish the teams doing the work from the audience of the result.
  const delegated =
    /(チーム|部署|部門|班|グループ)(?:と|、|・|および)[^。]{1,24}\1(?:で|に|が)(?:作業を|役割を)?(?:分担|委譲|担当)(?:して|し、|する|で|$)/.test(
      text
    );
  const groupAudience =
    /(?:複数の?|各|[2-9二三四五]つの?)(?:チーム|部署|部門|班|グループ)(?:用|向け|で(?:使|利用|運用|共有)|が(?:使|利用)|を(?:登録|管理))|(?:for|usedby)(?:multiple|several)teams/.test(
      text
    );
  const groups =
    !discussing &&
    (delegated ||
      (!groupAudience &&
        (has('coordination.groups') ||
          /独立.{0,32}(チーム|班|部門|部署|権限)|(?:複数の?|各|[2-9二三四五]つの?)(チーム|部門|部署|組織|班|グループ)|(?:部門|部署|組織|チーム)(?:ごと|間)|(?:multiple|separate|different)teams/.test(
            text
          ))));
  const coordinationNote = artifactRequested && conceptId(referenceText) === 'cap.review';
  const peers =
    !discussing &&
    (has('coordination.peers') ||
      has('cap.review') ||
      coordinationNote ||
      /互いに(?:評価|レビュー|検証)/.test(text) ||
      (!webSearch &&
        /並(?:列|行)(?:して|で|に)?(?:調査|探索|比較|試作)|(?:調査|探索|試作)を並(?:行|列)|探索.{0,36}比較|parallelexploration/.test(
          text
        )));
  const existing = artifactRequested && /既存|existing/.test(text);
  const simple = /小規模|シンプル|簡単な|簡易な|最小限|simple|minimal/.test(instruction);
  const compact = Boolean(proposal.compact || existing || simple || /だけを追加|のみ追加|絞り込みだけ/.test(text));
  const skipReviews: string[] = [];
  // A short opt-out after "…してください。" may look like material to
  // transform. It may only narrow the work, never grant new permissions.
  const refusal =
    /^(?:追加の?(?:査読|レビュー|評価)|技術査読|技術レビュー|独立査読|独立レビュー|利用者評価|途中参加|増員)(?:は|を)?(?:不要|なし|しない|禁止|省略)(?:です|でお願いします|でください)?[。.]?$/;
  const reviewPolicy =
    refusal.test(parts.source) && mission.trim() === parts.directive + parts.source
      ? instruction + ' ' + parts.source
      : instruction;
  if (/(?:利用者|ユーザ|userreviewer|使いやすさ|操作性|uxレビュー).{0,12}(?:不要|なし|しない|省略)/.test(reviewPolicy))
    skipReviews.push('UserReviewer');
  if (/(?:技術査読|技術レビュー|独立査読|独立レビュー).{0,5}(?:不要|なし|しない|省略)/.test(reviewPolicy))
    skipReviews.push('Reviewer');
  if (
    /(?:追加の?査読|追加の?レビュー|追加の?評価|途中参加|増員).{0,5}(?:不要|なし|しない|禁止|省略)/.test(reviewPolicy)
  )
    skipReviews.push('Reviewer', 'UserReviewer', 'Advisor');
  const operations = artifactRequested ? requestedOperations(request) : [];
  const features = {
    ...(skipReviews.length ? {skipReviews: [...new Set(skipReviews)]} : {}),
    ...(has('cap.usability') && !skipReviews.includes('UserReviewer') ? {userReview: true} : {}),
    ...(operations.length ? {operations} : {}),
    compact
  };
  const active = text.replace(
    /(?:同期|共有|認証|ログイン|外部通信|外部送信|クラウド)(?:を|は)?(?:使わず|行わず|行わない|なし|しない|せず|不要|禁止)/g,
    ''
  );
  const sync =
    searchFeature ||
    /同期|複数端末|共有|クラウド|認証|ログイン|外部通信|外部送信|メール送信|デプロイ|公開して|アップロード|サーバー保存/.test(
      active
    );
  const directed = Object.keys(taxonomy.structures).find(id => {
    const {name, cues = []} = taxonomy.structures[id];
    return [name, ...cues].some(s => text.startsWith(normalize(s).replace(/で$/, '') + 'で'));
  });
  const explicit =
    directed ||
    (!discussing &&
      (Object.keys(taxonomy.structures).find(id =>
        taxonomy.structures[id].cues?.some(s => text.includes(normalize(s)))
      ) ||
        Object.keys(taxonomy.structures).find(id => text.includes(normalize(taxonomy.structures[id].name)))));
  // A design response can refine app features but cannot replace the
  // organization the user saw and approved before the first call.
  const solo =
    simple &&
    !features.userReview &&
    !operations.length &&
    !/分担|並列|分業|複数の?エージェント|独立査読|独立レビュー/.test(instruction) &&
    (!webSearch || (studyOnly && researchers === 1));
  const suggestedStrategy = explicit || (groups ? 'federated' : peers ? 'swarm' : solo ? 'single' : 'hierarchical');
  const reason = explicit
    ? taxonomy.structures[explicit].definition
    : suggestedStrategy === 'single'
      ? '作業範囲が小さく分担が不要なので、総合担当1個体で順番に進めます。'
      : suggestedStrategy === 'federated'
        ? '班ごとに作業を委譲し、責任者間で仕様を調整します。'
        : suggestedStrategy === 'swarm'
          ? '対等な担当が複数の案を探索し、相互に評価します。'
          : webSearch
            ? 'Researcher が' +
              (perspectives.length > 1 ? perspectives.length + ' 観点を分担し、' : '公開資料を調査し、') +
              (studyOnly ? '出典の形式を検査します。' : '設計担当に根拠を渡します。')
            : artifactRequested
              ? roleLabel('Manager') + ' が仕様と統合を担当し、成果物の作成と試験設計を分担します。'
              : work === 'study'
                ? '調査の観点を分担し、責任者が結果を比較して統合します。'
                : work === 'document'
                  ? '構成と編集を責任者に集約し、執筆を委譲します。'
                  : '一つの成果物に向け、責任者が作業を分解し、成果を統合します。';
  return {
    category,
    work,
    existing,
    features,
    sync,
    suggestedStrategy,
    explicitStrategy: explicit || undefined,
    reason,
    webSearch,
    researchers,
    perspectives,
    researchReason,
    // Describing a search feature is not consent to research. A distinct
    // user authorization may still request it unless the task forbids it.
    researchAllowed: !restricted && !searchFeature && !aboutSearch,
    researchProhibited: restricted,
    artifactRequested,
    documentRequested,
    external,
    purpose,
    request,
    matches: [...matches]
  };
}
