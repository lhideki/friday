import {evidenceBytes, researchTasks} from '../tools/web-search.ts';
import type {Catalog, Plan, Stages, Task} from '../contracts/index.ts';
import {dispatchPolicy, subscribe} from '../fleet/dispatch.ts';
import {bindInstances, dependencyGraph, designGraph} from '../fleet/formation.ts';
import {assignDuties} from '../fleet/strategy.ts';
import {limitFor} from '../fleet/scaling.ts';
import {strategyBrief} from '../fleet/strategy-brief.ts';
import {conceptId, generationModels, modelPolicy, rolePolicy, taxonomy} from '../fleet/taxonomy.ts';
import {isWriting, stagesFor} from './deliverables.ts';
import {requiredLanguages, requestedOperations} from './mission.ts';
import type {MissionScope} from './scope.ts';
import {createTask} from './task.ts';
import {stageGraph} from './work-graph.ts';

// The Manager can order already approved work. A model response cannot
// add a tool, an assignee, a model call, or a new file permission.
export function orderAssignments(p: Plan, flow: string) {
  // An independent producer never reads another producer's unfinished work.
  if (p.formation.topology === 'isolated' || p.formation.dispatch?.sync === 'isolated') return;
  if (
    !['general', 'document'].includes(p.delivery.kind) ||
    !['analysisFirst', 'draftFirst'].includes(flow) ||
    !p.tasks.length
  )
    return;
  const [first, second] = flow === 'analysisFirst' ? ['T3', 'T2'] : ['T2', 'T3'];
  const a = p.tasks.find(t => t.id === first),
    b = p.tasks.find(t => t.id === second);
  if (!a || !b || a.join || b.join) return;
  // An explicit handoff replaces the default serial order in either direction.
  const analysis = first === 'T3' ? a : b;
  if (analysis.after) analysis.after = analysis.after.filter(id => id !== 'T2');
  a.deps = a.deps.filter(d => d !== second);
  if (!b.deps.includes(first)) b.deps.push(first);
  b.needs = [...new Set([...(b.needs ?? []), ...a.files])];
  b.prior = first;
  delete a.subscription;
  delete b.subscription;
  const i = p.tasks.indexOf(a),
    j = p.tasks.indexOf(b);
  if (i > j) [p.tasks[i], p.tasks[j]] = [b, a];
  p.flow = flow;
  p.reason =
    flow === 'analysisFirst'
      ? '分析担当の所見を先に集めてから原稿を作成します。'
      : '原稿を作成し、分析担当がその内容と根拠を照合します。';
  p.graph = dependencyGraph(p.tasks);
  if (!p.formation.protocols.includes('sequential')) p.formation.protocols = [...p.formation.protocols, 'sequential'];
  p.observer = strategyBrief(p);
}

const specs: Stages = {
  T1: ['設計', 'cap.design', [], ['spec.json'], 3, 700, 1350],
  T2: ['成果物の作成', 'cap.author', ['T1'], ['artifact.txt'], 2, 2400, 3400],
  T3: ['受入試験の設計', 'cap.cases', ['T1'], ['criteria.json'], 2, 2200, 1650],
  T4: ['統合', 'cap.merge', ['T2', 'T3'], ['README.md'], 1, 2100, 550],
  T5: ['成果物の試験', 'cap.test', ['T4'], ['tests.json'], 0, 0, 0]
};

export function validate(tasks: Task[], registry = taxonomy.agents, required = Object.keys(specs)) {
  const errors = [],
    owners = new Map<string, string>(),
    duties = new Map<string, Set<string>>(),
    seen = new Set<string>();
  for (const task of tasks) {
    const agent = registry[task.agent];
    const instance = task.instance ?? task.agent;
    const roles = duties.get(instance) ?? new Set();
    for (const role of [task.primaryRole, task.role, task.duty]) if (role) roles.add(role);
    duties.set(instance, roles);
    if (!agent?.skills.some(skill => conceptId(skill) === task.cap))
      errors.push(task.id + ' 必要能力が不足しています　' + task.cap);
    if (
      task.webSearch &&
      (!(agent?.role === 'Researcher' || agent?.also?.includes('Researcher')) ||
        !taxonomy.concepts['cap.research'].requires?.every(cap => agent.skills.includes(cap)))
    )
      errors.push(task.id + ' Web 検索と出典記録の能力が必要です');
    if (!task.model) errors.push(task.id + ' に適合するモデルがありません');
    if (seen.has(task.id) || [...task.deps, ...(task.after ?? [])].some(d => !seen.has(d)))
      errors.push(task.id + ' 依存関係が不正です');
    seen.add(task.id);
    for (const file of [...task.files, ...(task.optionalFiles ?? [])]) {
      if (!agent?.allow.includes(file)) errors.push(task.id + ' に書込権限がありません　' + file);
      if (owners.has(file)) errors.push('書込先が競合しています　' + file);
      owners.set(file, task.id);
    }
  }
  for (const [id, roles] of duties)
    for (const role of roles)
      for (const other of taxonomy.roles[role]?.separateFrom ?? [])
        if (roles.has(other)) errors.push(id + ' は ' + role + ' と ' + other + ' を兼務できません。');
  for (const id of required) if (!seen.has(id)) errors.push(id + ' が未割当です');
  return errors;
}

export function assignTasks(scope: MissionScope, registry: typeof taxonomy.agents, catalog: Catalog) {
  const {options, classification, delivery, researchOnly, writing, supported} = scope;
  const {attachments, instructions} = scope.settings;
  const {work, features} = classification;
  const {webSearch, countAllowed, perspectives, researchers} = scope.research;
  const {resolved, single, allowJoins} = scope.strategy;
  const workflow = researchOnly ? undefined : delivery.kind;
  // A small change still has two independent contracts. Share one
  // producer only when the configured Worker pool has a single slot.
  const shared = workflow === 'artifact' && features.compact && resolved === 'hierarchical' && limitFor('Worker') === 1;
  const stages = stagesFor(delivery, specs);
  const topics = webSearch && countAllowed ? perspectives : work === 'study' ? ['根拠の提供'] : [];
  const graph: string[][] = supported ? [] : designGraph(resolved, topics);
  // The generalist owns one research file and one search authorization.
  const combine = single && researchers > 1 && countAllowed;
  const research =
    supported && webSearch ? researchTasks(combine ? [perspectives.join('・')] : perspectives, registry, single) : [];
  const researchIds = research.map(t => t.id);

  const sequence = single && isWriting(workflow) ? 'serial' : shared || single ? 'handoff' : 'parallel';
  const graphSteps = supported && !researchOnly ? stageGraph(stages, sequence) : [];
  const workTasks = graphSteps.map(({id, name, cap, deps, after, files, quality, input, output, tool, needs}) => {
    const role =
      id === 'T5'
        ? 'Verifier'
        : single
          ? 'Generalist'
          : ['cap.design', 'cap.merge'].includes(cap)
            ? 'Manager'
            : cap === 'cap.review'
              ? 'Reviewer'
              : cap === 'cap.usability'
                ? 'UserReviewer'
                : undefined;
    const required = shared && taxonomy.concepts[cap].parent === 'cap.produce' ? ['cap.author', 'cap.cases'] : [cap];
    const candidates = Object.entries(registry).filter(
      ([, a]) =>
        (role ? a.role === role : ['Worker', 'Analyst'].includes(a.role)) &&
        required.every(c => a.skills.some(skill => conceptId(skill) === c)) &&
        files.every(f => a.allow.includes(f)) &&
        (a.role !== 'Worker' || shared || a.skills.length === 1)
    );
    candidates.sort(([, a], [, b]) => a.allow.length - b.allow.length);
    const who = candidates[0]?.[0] || 'unassigned';
    const agent = registry[who];
    // A dry run checks the same assignments and dependencies. It never
    // publishes a mock implementation or exposes a link to a simulated result.
    if (delivery.simulation) {
      if (['T2', 'T3', 'T4'].includes(id)) files = [];
      needs = needs.filter(f => f === 'spec.json');
    }
    const code = delivery.purpose === 'code' && ['T2', 'T4'].includes(id);
    const context = code
      ? '指定言語の構文と入出力条件'
      : delivery.goals && quality
        ? '計算結果の限界と利用上の注意'
        : undefined;
    return createTask({
      id,
      name,
      cap,
      agent: who,
      role: agent?.role,
      ...(workflow ? {workflow} : {}),
      ...(id === 'T2' && delivery.useSource && !delivery.convert ? {useSource: true} : {}),
      deps: id === 'T1' ? researchIds : id === 'T2' && delivery.dynamic ? [...deps, ...researchIds] : deps,
      ...(after ? {after} : {}),
      needs,
      ...(tool ? {tool} : {}),
      ...(quality && scope.agentTools && (!tool || delivery.dynamic) ? {agentTools: true} : {}),
      files: [...files],
      optionalFiles: id === 'T5' && !writing && !delivery.simulation ? ['preview.png', 'mobile.png'] : [],
      quality,
      input,
      output,
      ...modelPolicy(cap, context),
      ...(rolePolicy(catalog, agent?.role, cap) ? {preferredEffort: taxonomy.roleDefaults.effort} : {}),
      ...(code ? {skill: 'coding'} : {})
    });
  });
  const tasks: Task[] = [...research, ...workTasks];
  const assessFleet = !!(catalog.live && (options.assessFleet ?? options.languageRoles) && allowJoins && !researchOnly);
  if (assessFleet) {
    const available = classification.researchAllowed && !webSearch && generationModels(catalog).some(m => m.webSearch);
    for (const t of workTasks.filter(t => t.role === 'Manager' && t.quality && !t.refinement)) {
      const candidates =
        t.id === 'T1' && !delivery.goals
          ? ['Advisor', 'Reviewer', 'UserReviewer'].filter(role => !features.skipReviews?.includes(role))
          : [];
      if (available && (t.id === 'T1' || !delivery.metric)) candidates.push('Researcher');
      if (candidates.length) t.fit = {strategy: resolved, candidates};
    }
  }
  if (supported && researchOnly)
    tasks.push(
      createTask({
        id: 'T5',
        name: '出典形式検査',
        cap: 'cap.checkCitations',
        agent: 'citations',
        role: 'CitationChecker',
        deps: researchIds,
        files: ['tests.json'],
        optionalFiles: [],
        quality: 0,
        input: 0,
        output: 0
      })
    );
  assignDuties(resolved, tasks);
  const instances = bindInstances(tasks, instructions, attachments);
  if (workflow === 'artifact') {
    const changes = tasks.flatMap(t => t.instructions ?? []);
    if (changes.some(message => requiredLanguages(message).length)) delivery.requiredLanguages = ['ja', 'en'];
    // An instruction to a researcher or reviewer does not change the output requirements.
    const shared = tasks.filter(t => ['cap.design', 'cap.author'].includes(t.cap)).flatMap(t => t.instructions);
    if (shared.length) {
      const actions = requestedOperations([classification.request, ...shared].join('\n'));
      if (actions.length) features.operations = actions;
    }
  }
  const structure = taxonomy.structures[resolved];
  if (catalog.live) subscribe(tasks, dispatchPolicy(structure.topology, structure.protocols), delivery);
  const design = tasks.find(t => t.id === 'T1');
  if (design && research.length) {
    design.evidenceLimit = evidenceBytes * research.length;
    if (delivery.dynamic) tasks.find(t => t.id === 'T2')!.evidenceLimit = design.evidenceLimit;
    design.input += 450 * research.length;
    // Reuse the recipient's own evidence when editing prose. Do not
    // transfer sources to a separate merge duty or an independent author.
    const editor = tasks.find(t => t.id === 'T4');
    if (
      catalog.live &&
      isWriting(workflow) &&
      !delivery.file &&
      editor?.quality &&
      editor.instance === design.instance &&
      editor.duty === design.duty
    ) {
      editor.evidenceLimit = design.evidenceLimit;
      editor.input += 450 * research.length;
    }
  }

  const required = [...researchIds, ...(researchOnly ? ['T5'] : Object.keys(stages))];
  return {graph, combine, research, tasks, required, instances, assessFleet};
}
