import type {Check, Files, Plan, Run, Task} from '../../contracts/index.ts';

// Model-free runs exercise scheduling, dependencies, intervention and retry.
// They have no implementation files and cannot pass browser acceptance tests.
export function simulatedFiles(t: Task, plan: Plan): Files {
  if (t.id !== 'T1') return {};
  const trace = {
    simulation: true,
    languages: plan.delivery.requiredLanguages,
    assignments: plan.tasks.filter(job => !job.join).map(({id, instance, cap, deps}) => ({id, instance, cap, deps}))
  };
  return {'spec.json': JSON.stringify(trace, null, 2)};
}

export function simulationChecks(s: Run, files: Files, user = false): Check[] {
  const spec: {simulation: boolean; assignments: Pick<Task, 'id' | 'instance' | 'deps'>[]} = JSON.parse(
    files['spec.json']
  );
  const checks: Check[] = [];
  function check(name: string, ok: unknown, target: string) {
    checks.push({name: '模擬実行・' + name, ok: !!ok, target});
  }
  const done = (id: string) => s.done.includes(id) && s.results[id];
  const assigned = (id: string) => spec.assignments.some(job => job.id === id && job.instance);
  const depends = (id: string, required: string) =>
    spec.assignments.some(job => job.id === id && job.deps.includes(required));
  if (user) {
    check('要件の担当を確認します', assigned('T1'), 'T1');
    check('成果物の担当を確認します', assigned('T2'), 'T2');
    check('試験設計の担当を確認します', assigned('T3'), 'T3');
    check('成果物と試験を統合する計画です', depends('T4', 'T2') && depends('T4', 'T3'), 'T2');
    check('検査を計画しています', assigned('T5'), 'T2');
    return checks;
  }
  check('仕様を記録しました', spec.simulation && done('T1'), 'T1');
  check('作成担当に引き継ぎました', depends('T2', 'T1') && done('T2'), 'T2');
  check(
    '試験設計担当に引き継ぎました',
    depends('T3', 'T1') && done('T3') && !(s.plan.config.fault && s.iteration === 1),
    'T3'
  );
  check('両担当の作業後に統合しました', depends('T4', 'T2') && depends('T4', 'T3') && done('T4'), 'T4');
  return checks;
}
