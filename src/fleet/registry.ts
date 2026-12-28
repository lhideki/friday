import {maxSeconds} from '../shared/time.ts';
import {readFileSync} from 'node:fs';
import {parse} from 'yaml';
import type {
  AgentConfig,
  Executor,
  FleetConfig,
  InstanceLimits,
  PolicyConfig,
  Registry,
  Role
} from '../contracts/index.ts';
import {levels, systemsFor, validEfforts} from '../models/effort.ts';
import {openAIModels} from '../models/catalog.ts';

const instanceCeiling = (id: string) => (id === 'worker' ? 10 : 3);

function read<T>(name: string, sections: string[]): T {
  const file = name + '.yaml';
  try {
    const data = parse(readFileSync(new URL('../../config/' + file, import.meta.url), 'utf8'));
    for (const key of sections) if (!data?.[key]) throw Error(key + ' がありません');
    for (const key of Object.keys(data)) if (!sections.includes(key)) throw Error('不明な項目 ' + key);
    return data;
  } catch (error) {
    throw Error(file + '　' + (error instanceof Error ? error.message : String(error)));
  }
}

// Stop at the edited field, before a mission or any model call is possible.
export function validateRegistry(t: Registry) {
  const require = (ok: unknown, path: string, reason: string) => {
    if (!ok) throw Error(path + '　' + reason);
  };
  const named = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
  const refs = (path: string, items: string[], allowed: object) => {
    require(Array.isArray(items), path, 'リストで指定してください');
    for (const id of items) require(Object.hasOwn(allowed, id), path, '参照先がありません ' + id);
  };
  const dispatch = 'fleet-strategy.yaml dispatch';
  const {priority, aging} = t.dispatch ?? {};
  const kinds = ['repair', 'review', 'work', 'advice'];
  for (const field of Object.keys(t.dispatch ?? {}))
    require(['priority', 'aging'].includes(field), dispatch + '.' + field, '未定義のキュー設定です');
  require(Number.isInteger(aging) && aging >= 1 && aging <= 99, dispatch + '.aging', '1〜99 の整数で指定してください');
  require(priority && Object.keys(priority).length === kinds.length, dispatch +
    '.priority', '4種類の優先度を指定してください');
  for (const kind of kinds)
    require(Number.isInteger(priority[kind]) && priority[kind] >= 0 && priority[kind] <= 99, dispatch +
      '.priority.' +
      kind, '0〜99 の整数で指定してください');
  for (const [id, source] of Object.entries(t.sources)) {
    const path = 'fleet-strategy.yaml sources.' + id;
    require(named(source?.name) && named(source.url), path, 'name と url が必要です');
    require(source.url === '../README.md' ||
      (URL.canParse(source.url) && new URL(source.url).protocol === 'https:'), path +
      '.url', 'HTTPS の出典を指定してください');
  }
  for (const axis of ['structures', 'roles', 'protocols', 'topologies'] as const) {
    for (const [id, common] of Object.entries(t[axis])) {
      const path = (axis === 'roles' ? 'agents.yaml ' : 'fleet-strategy.yaml ') + axis + '.' + id;
      require(named(common?.name) && named(common.definition), path, 'name と definition が必要です');
      refs(path + '.sources', common.sources, t.sources);
      require(common.sources.length, path + '.sources', '出典を指定してください');
      if (axis === 'roles') {
        const entry = t.roles[id];
        refs(path + '.group', [entry.group], t.roleGroups);
        refs(path + '.separateFrom', entry.separateFrom ?? [], t.roles);
        require(named(entry.output), path + '.output', '担当する成果を指定してください');
        require(['agent', 'tool', 'runtime', 'human'].includes(entry.actor), path + '.actor', '実行主体が不正です');
      } else if (axis === 'protocols') {
        const entry = t.protocols[id];
        if (entry.sync !== undefined)
          require(['inputs', 'serial', 'isolated'].includes(entry.sync), path + '.sync', '同期条件が不正です');
        if (entry.exchange !== undefined)
          require(['peer', 'team', 'delegate', 'topic'].includes(entry.exchange), path +
            '.exchange', '通信方法が不正です');
      } else if (axis === 'structures') {
        const entry = t.structures[id];
        refs(path + '.roles', entry.roles, t.roles);
        refs(path + '.topology', [entry.topology], t.topologies);
        refs(path + '.protocols', entry.protocols, t.protocols);
        require(entry.protocols.length && new Set(entry.protocols).size === entry.protocols.length, path +
          '.protocols', '協調方法を重複なく指定してください');
        const rules = entry.protocols.map(key => t.protocols[key]);
        require(!rules.some(r => r.exchange) ||
          (!['solo', 'isolated'].includes(entry.topology) &&
            !rules.some(r => ['serial', 'isolated'].includes(r.sync ?? ''))), path +
          '.protocols', '単一・独立構成では担当間の直接交換を許可できません');
        require(entry.roles.includes(entry.researchTo), path + '.researchTo', '受取役を roles から選んでください');
        if (entry.workAs !== undefined)
          require(Array.isArray(entry.workAs) && [1, 2].includes(entry.workAs.length), path +
            '.workAs', '分担する役割を1〜2件指定してください');
        for (const [key, ids] of [
          ['researchTo', [entry.researchTo]],
          ['workAs', entry.workAs ?? []],
          ['mergeAs', [entry.mergeAs ?? entry.researchTo]]
        ] as const)
          for (const role of ids)
            require(entry.roles.includes(role) && t.roles[role].actor === 'agent', path +
              '.' +
              key, 'roles のエージェントから選んでください ' + role);
        const minimum: Record<string, number> = {multiParent: 4, star: 3, mesh: id === 'swarm' ? 2 : 3};
        const min = minimum[entry.topology] ?? 2;
        require(entry.roles.length >= min, path + '.roles', '経路には ' + min + ' 役以上が必要です');
        require(entry.stage === 'runtime', path + '.stage', 'すべての構造で共通の実行基盤を使用します');
      }
    }
  }
  for (const kind of ['always', 'onDemand'] as const)
    refs('fleet-strategy.yaml commonRoles.' + kind, t.commonRoles[kind], t.roles);
  require(['Observer', 'Reporter'].every(
    role => t.commonRoles.always.includes(role) && t.roles[role].actor === 'runtime'
  ) &&
    ['Researcher', 'ToolMaker'].every(role =>
      t.commonRoles.onDemand.includes(role)
    ), 'fleet-strategy.yaml commonRoles', '全編成に Observer と Reporter、必要時に Researcher と ToolMaker を指定してください');
  const maker = t.agents['tool-maker'];
  require(maker?.role === 'ToolMaker' &&
    maker.skills.length === 1 &&
    maker.skills[0] === 'cap.makeTool' &&
    !maker.also?.length &&
    maker.allow?.length === 0 &&
    t.roles.ToolMaker.separateFrom?.includes(
      'Verifier'
    ), 'agents.yaml roles.ToolMaker', '作成と検査を分離し、共有ツールの作成だけを許可してください');
  const fuzzy = t.roles.UserReviewer.fuzzy;
  const path = 'agents.yaml roles.UserReviewer.fuzzy';
  require(Number.isInteger(fuzzy?.trials) && fuzzy.trials >= 1 && fuzzy.trials <= 5, path +
    '.trials', '1〜5 の整数で指定してください');
  require(Number.isInteger(fuzzy.threshold) && fuzzy.threshold >= 0 && fuzzy.threshold <= 100, path +
    '.threshold', '0〜100 の整数で指定してください');
  for (const key of Object.keys(fuzzy))
    require(['trials', 'threshold'].includes(key), path + '.' + key, '未定義の評価項目です');
  const budget = t.roles.Observer.budget;
  const policy = 'agents.yaml roles.Observer.budget';
  refs(policy + '.reviews', budget?.reviews, t.roles);
  require(new Set(budget.reviews).size === budget.reviews.length &&
    budget.reviews.every(role => ['Reviewer', 'UserReviewer'].includes(role)), policy +
    '.reviews', 'Reviewer と UserReviewer から重複なく指定してください');
  require(typeof budget.recheckAfterSettlement === 'boolean', policy +
    '.recheckAfterSettlement', 'true または false を指定してください');
  require(Number.isInteger(budget.extendedAtMultiple) && budget.extendedAtMultiple >= 0, policy +
    '.extendedAtMultiple', '0以上の整数で指定してください');
  require(Number.isInteger(budget.adviseAfter) && budget.adviseAfter >= 1, policy +
    '.adviseAfter', '1以上の整数で指定してください');
  require(Number.isInteger(budget.repairReservePercent) &&
    budget.repairReservePercent >= 0 &&
    budget.repairReservePercent <= 100, policy + '.repairReservePercent', '0〜100 の整数で指定してください');
  require(Number.isInteger(budget.improvementPasses) &&
    budget.improvementPasses >= 0 &&
    budget.improvementPasses <= 5, policy + '.improvementPasses', '0〜5 の整数で指定してください');
  require(Number.isInteger(budget.defaultSeconds) &&
    budget.defaultSeconds >= 1 &&
    budget.defaultSeconds <= maxSeconds, policy + '.defaultSeconds', '1〜' + maxSeconds + ' の整数で指定してください');
  require(Number.isInteger(budget.manualPatience) && budget.manualPatience >= 0 && budget.manualPatience <= 5, policy +
    '.manualPatience', '0〜5 の整数で指定してください');
  require(Number.isInteger(budget.repairPatience) && budget.repairPatience >= 1 && budget.repairPatience <= 20, policy +
    '.repairPatience', '1〜20 の整数で指定してください');
  require(Number.isInteger(budget.targetTrials) && budget.targetTrials >= 0 && budget.targetTrials <= 96, policy +
    '.targetTrials', '0〜96 の整数で指定してください');
  require(Number.isInteger(budget.improvementTarget) &&
    budget.improvementTarget >= 0 &&
    budget.improvementTarget <= 100, policy + '.improvementTarget', '0〜100 の整数で指定してください');
  for (const key of Object.keys(budget))
    require([
      'reviews',
      'recheckAfterSettlement',
      'extendedAtMultiple',
      'adviseAfter',
      'repairReservePercent',
      'improvementPasses',
      'improvementTarget',
      'defaultSeconds',
      'manualPatience',
      'repairPatience',
      'targetTrials'
    ].includes(key), policy + '.' + key, '未定義の予算項目です');
  for (const [id, c] of Object.entries(t.concepts)) {
    const path = (id.startsWith('cap.') ? 'agents.yaml capabilities.' : 'fleet-strategy.yaml concepts.') + id;
    require(named(c?.name) && named(c.definition), path, 'name と definition が必要です');
    if (c.parent) refs(path + '.parent', [c.parent], t.concepts);
    for (const key of ['related', 'requires'] as const) refs(path + '.' + key, c[key] ?? [], t.concepts);
    const seen = new Set([id]);
    for (let parent = c.parent; parent; parent = t.concepts[parent]?.parent) {
      require(!seen.has(parent), path + '.parent', '上位概念が循環しています');
      seen.add(parent);
    }
  }
  for (const [id, a] of Object.entries(t.agents)) {
    const path = 'agents.yaml roles.' + a?.role + '.executors.' + id;
    require(/^[a-zA-Z][\w-]*$/.test(id) &&
      id !== 'fleet' &&
      a &&
      typeof a === 'object', path, '実行者の ID と定義を確認してください');
    refs(path + '.role', [a.role], t.roles);
    refs(path + '.also', a.also ?? [], t.roles);
    const roles = [a.role, ...(a.also ?? [])];
    for (const role of roles) {
      const {actor, separateFrom = []} = t.roles[role];
      require(['agent', 'tool'].includes(actor), path + '.role', '実行者に割り当てられない役割です ' + role);
      require(!separateFrom.some(other => roles.includes(other)), path + '.also', '分離すべき役割が兼務されています ' +
        role);
    }
    refs(path + '.skills', a.skills, t.concepts);
    for (const skill of a.skills) {
      require(skill.startsWith('cap.'), path + '.skills', '能力 ID を指定してください ' + skill);
      for (const need of t.concepts[skill].requires ?? [])
        require(a.skills.includes(need), path + '.skills', skill + ' には ' + need + ' が必要です');
    }
    require(Array.isArray(a.allow) && a.allow.every(file => /^[a-zA-Z0-9-]+\.[a-z]+$/.test(file)), path +
      '.allow', 'ファイル名を確認してください');
  }
  const profile = t.instances.researcher;
  for (const id of ['worker', 'user-reviewer'] as const) {
    const limit = instanceCeiling(id);
    const max = t.instances[id]?.max;
    require(Number.isInteger(max) && max >= 1 && max <= limit, 'agents.yaml roles.' +
      (id === 'worker' ? 'Worker' : 'UserReviewer') +
      '.instances.max', '1〜' + limit + ' の範囲で指定してください');
  }
  const {max, approaches} = t.instances.worker;
  require(Array.isArray(approaches) &&
    approaches.length >= max &&
    approaches.every(label => named(label) && label.trim() === label && label.length <= 40 && !/[\r\n]/.test(label)) &&
    new Set(approaches).size ===
      approaches.length, 'agents.yaml roles.Worker.instances.approaches', '最大個体数分の分担名を、それぞれ重複なく 1 行 40 文字以内で指定してください');
  require(profile?.min === 1 &&
    Number.isInteger(profile.max) &&
    profile.max >= 1 &&
    profile.max <= 3 &&
    Array.isArray(profile.perspectives) &&
    profile.perspectives.length >= profile.max &&
    profile.perspectives.every(
      p => named(p?.name) && p.name !== 'none' && Array.isArray(p.cues) && p.cues.every(named)
    ) &&
    new Set(profile.perspectives.map(p => p.name)).size ===
      profile.perspectives
        .length, 'agents.yaml roles.Researcher.instances', '1〜3 個体分の観点と判定語を指定してください');
  for (const id of ['researcher', 'solo', 'citations', 'test'])
    require(Object.hasOwn(t.agents, id), 'agents.yaml roles.*.executors.' + id, '実行に必要な登録がありません');
  for (const id of ['design', 'develop', 'study', 'document', 'general', 'swarm', 'federated', 'coordinate', 'merge']) {
    const path = 'model-policy.yaml planning.' + id;
    const job = t.planning[id];
    require(named(job?.name), path + '.name', '見積もり用の作業名が必要です');
    refs(path + '.skill', [job.skill], t.modelSkills);
    require([1, 2, 3].includes(job.quality), path + '.quality', '1〜3 の整数で指定してください');
    for (const key of ['input', 'output'] as const)
      require(Number.isSafeInteger(job[key]) && job[key] > 0, path + '.' + key, '正の整数で指定してください');
  }
  const catalog = Object.fromEntries(openAIModels.map(m => [m.id, m]));
  for (const model of openAIModels)
    refs('openai.json profiles.' + model.profile + '.skills', model.skills ?? [], t.modelSkills);
  const system2 = 'model-policy.yaml system2Models';
  refs(system2, t.system2Models, catalog);
  require(t.system2Models.length > 0, system2, '生成候補がありません');
  require(new Set(t.system2Models).size === t.system2Models.length, system2, 'モデルが重複しています');
  const candidates = Object.fromEntries(t.system2Models.map(id => [id, catalog[id]]));
  const modelList = (path: string, list: string[]) => {
    refs(path, list, candidates);
    require(new Set(list).size === list.length, path, 'モデルが重複しています');
  };
  const defaults = 'model-policy.yaml roleDefaults';
  const {roles, effort, models} = t.roleDefaults;
  refs(defaults + '.roles', roles, t.roles);
  require(new Set(roles).size === roles.length, defaults + '.roles', '役割が重複しています');
  require(levels.includes(effort), defaults + '.effort', '生成時の推論量が不正です');
  modelList(defaults + '.models', models);
  for (const cap of [
    'cap.design',
    'cap.author',
    'cap.cases',
    'cap.merge',
    'cap.draft',
    'cap.analyze',
    'cap.research',
    'cap.advice',
    'cap.review',
    'cap.usability',
    'cap.fit',
    'cap.composeTool',
    'cap.makeTool',
    'cap.inspectTool'
  ])
    require(t.routing[cap], 'model-policy.yaml routing.' + cap, 'モデル選択の方針がありません');
  for (const [cap, rule] of Object.entries(t.routing)) {
    const path = 'model-policy.yaml routing.' + cap;
    refs(path, [cap], t.concepts);
    require(cap.startsWith('cap.') &&
      rule &&
      typeof rule === 'object', path, '能力ごとにモデル選択の方針を指定してください');
    for (const key of Object.keys(rule))
      require(['skill', 'effort', 'focus', 'targetModels'].includes(key), path + '.' + key, '未定義のモデル設定です');
    refs(path + '.skill', [rule.skill], t.modelSkills);
    require(levels.includes(rule.effort), path + '.effort', '生成時の推論量が不正です');
    if (rule.targetModels !== undefined) modelList(path + '.targetModels', rule.targetModels);
    require(named(rule.focus) && rule.focus.length <= 80, path +
      '.focus', '判定する観点を80文字以内で指定してください');
  }
  for (const model of t.catalog.models) {
    require(model.decisions === undefined || typeof model.decisions === 'boolean', 'model-policy.yaml catalog.models.' +
      model.id +
      '.decisions', '真偽値で指定してください');
    require(model.decisionOnly
      ? model.decisions && !model.efforts
      : validEfforts(model.efforts), 'model-policy.yaml catalog.models.' +
      model.id +
      '.efforts', '推論量の指定を確認してください');
  }
  return t;
}

// Author each role once. The runtime still uses the stable, flat executor
// IDs in plans and histories, independent of the location of their YAML.
export function agentRegistry({roleGroups, roles, capabilities}: AgentConfig) {
  const agents: Record<string, Executor> = {},
    instances: Record<string, InstanceLimits> = {},
    definitions: Record<string, Role> = {};
  for (const [role, fields] of Object.entries(roles)) {
    const path = 'agents.yaml roles.' + role;
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw Error(path + '　役割の定義が必要です');
    const {executors = {}, instances: limit, ...definition} = fields;
    if (!executors || typeof executors !== 'object' || Array.isArray(executors))
      throw Error(path + '.executors　実行者 ID ごとに定義してください');
    definitions[role] = {actor: 'agent', ...definition};
    if (limit !== undefined) {
      const id = role.replace(/[A-Z]/g, (letter, index) => (index ? '-' : '') + letter.toLowerCase());
      const upper = instanceCeiling(id);
      if (!Number.isInteger(limit?.max) || limit.max < 1 || limit.max > upper)
        throw Error(path + '.instances.max　1〜' + upper + ' の整数で指定してください');
      instances[id] = limit;
    }
    for (const [id, profile] of Object.entries(executors)) {
      if (Object.hasOwn(agents, id) || !/^[a-zA-Z][\w-]*$/.test(id))
        throw Error(path + '.executors.' + id + '　実行者 ID が不正または重複しています');
      if (!profile || Object.keys(profile).some(k => !['skills', 'allow', 'also'].includes(k)))
        throw Error(path + '.executors.' + id + '　skills、allow、also で指定してください');
      agents[id] = {role, ...profile};
    }
  }
  return {roleGroups, roles: definitions, agents, instances, capabilities};
}

export function loadRegistry(): Registry {
  const data = read<FleetConfig>('fleet-strategy', [
    'version',
    'dispatch',
    'commonRoles',
    'structures',
    'topologies',
    'protocols',
    'concepts',
    'sources'
  ]);
  for (const entry of Object.values(data.structures)) entry.stage ??= 'runtime';
  const {capabilities, ...agents} = agentRegistry(read<AgentConfig>('agents', ['roleGroups', 'roles', 'capabilities']));
  if (
    Object.keys(capabilities).some(id => !id.startsWith('cap.')) ||
    Object.keys(data.concepts).some(id => id.startsWith('cap.'))
  )
    throw Error('cap. の能力は agents.yaml の capabilities にだけ登録してください');
  const registry = validateRegistry({
    ...data,
    ...agents,
    concepts: {...data.concepts, ...capabilities},
    ...read<PolicyConfig>('model-policy', [
      'modelSkills',
      'system2Models',
      'roleDefaults',
      'routing',
      'planning',
      'catalog'
    ])
  } as Registry);
  for (const model of registry.catalog.models) model.systems = systemsFor(model);
  return registry;
}
