import type {Catalog, Instruction, Join, Selection, Task} from '../contracts/index.ts';
import {bindInstances} from '../fleet/formation.ts';
import {divideReview} from '../fleet/scaling.ts';
import {modelPolicy, rolePolicy, taxonomy} from '../fleet/taxonomy.ts';
import {roleChoices} from '../models/role-selection.ts';
import {assignModels} from '../models/selection.ts';
import {isWriting} from '../planning/deliverables.ts';
import {createTask} from '../planning/task.ts';

interface SupportContract {
  id?: string;
  name?: string;
  file?: string;
  agent: string;
  cap: string;
  deps: string[];
  consumers: string[];
}
type Workload = Pick<Task, 'id' | 'name' | 'files' | 'deps' | 'after' | 'checkIndices'>;

export const noteBytes = 1536;
export const userReviewReason = '初めて使う人の視点で利用手順と結果を確認します。';

// The runtime owns placement and output paths. ToolMaker receives a bounded
// request and publishes only a receipt after the independent local checks.
export const contracts: Record<string, SupportContract> = {
  ToolMaker: {
    id: 'M1',
    name: '共有ツールの作成',
    agent: 'tool-maker',
    cap: 'cap.makeTool',
    deps: ['T1'],
    consumers: ['T2', 'T3', 'T4']
  },
  Advisor: {
    id: 'A1',
    name: '実装への助言',
    agent: 'advisor',
    cap: 'cap.advice',
    file: 'advice.json',
    deps: ['T1'],
    consumers: ['T2', 'T3']
  },
  Reviewer: {
    id: 'Q1',
    name: '独立査読',
    agent: 'reviewer',
    cap: 'cap.review',
    file: 'review.json',
    deps: ['T2', 'T3'],
    consumers: ['T4']
  },
  UserReviewer: {agent: 'user-reviewer', cap: 'cap.usability', deps: ['T2', 'T3'], consumers: ['T4']}
};

export function supportTasks(
  join: Join,
  count: number,
  catalog: Catalog,
  options: Omit<Selection, 'mode'> & {mode?: string; reviewTier?: string},
  instructions: Instruction[] = []
): Task[] {
  const c = contracts[join.role];
  if (!c || (join.role === 'ToolMaker') !== !!join.toolRequest) return [];
  const agent = taxonomy.agents[c.agent],
    rule = taxonomy.routing[c.cap];
  if (!agent || agent.role !== join.role || !agent.skills.includes(c.cap) || !rule) return [];
  const workloads: Workload[] =
    join.role === 'UserReviewer'
      ? divideReview(count)
      : [
          {
            id: c.id!,
            name: join.toolRequest?.previous ? '共有ツールの改善' : c.name!,
            files: c.file ? [c.file] : [],
            deps: [...c.deps]
          }
        ];
  if (join.role === 'UserReviewer' && isWriting(options.workflow))
    for (const work of workloads) {
      work.name =
        count === 1
          ? '読み手の視点で確認'
          : work.checkIndices?.includes(2)
            ? '確認事項と見出し'
            : work.checkIndices?.includes(0)
              ? '導入と本文'
              : '仮置き表現の確認';
      // The draft-only checks do not consume the separate analyst's findings.
      // Browser walkthroughs still need a complete, loadable application.
      delete work.after;
    }
  if (workloads.some(w => !w.files.every(name => agent.allow.includes(name)))) return [];
  const tasks = workloads.map(work =>
    createTask({
      cap: c.cap,
      agent: c.agent,
      role: agent.role,
      optionalFiles: [],
      quality: 3,
      input: join.toolRequest ? 1200 : 180,
      output: join.toolRequest ? 1600 : 65,
      ...modelPolicy(
        c.cap,
        isWriting(options.workflow) && !join.toolRequest
          ? join.role === 'UserReviewer'
            ? '読みやすさと見出しの区別'
            : '原稿と依頼の整合性、裏付けの有無'
          : undefined
      ),
      ...(options.workflow ? {workflow: options.workflow} : {}),
      ...(join.toolRequest ? {workflow: 'maker'} : {}),
      join,
      ...work
    })
  );
  if (join.toolRequest) {
    const cap = 'cap.inspectTool';
    if (!taxonomy.agents['tool-verifier']?.skills.includes(cap)) return [];
    tasks.push(
      createTask({
        id: 'V1',
        role: 'Verifier',
        agent: 'tool-verifier',
        cap,
        workflow: 'tool-check',
        name: 'ツールの独立検査',
        deps: ['M1'],
        files: [],
        optionalFiles: [],
        quality: 3,
        input: 2200,
        output: 500,
        ...modelPolicy(cap),
        join: {...join, role: 'Verifier'}
      })
    );
  }
  bindInstances(tasks, instructions);
  for (const task of tasks) {
    const policy = rolePolicy(catalog, task.role);
    if (policy) task.preferredEffort = policy.effort;
  }
  const selection = {...options, mode: 'fleet'};
  assignModels(tasks, catalog, selection);
  if (options.reviewTier)
    for (const task of tasks) {
      const first = roleChoices(task, catalog, selection, options.reviewTier).next();
      if (!first.done) Object.assign(task, first.value);
    }
  return tasks;
}
