import type {Catalog, Selection, Task} from '../contracts/index.ts';
import {rolePolicy} from '../fleet/taxonomy.ts';
import {assignModels} from './selection.ts';

// Apply role priority only to candidates that passed the ordinary eligibility
// checks, including recent failures. The caller prices each candidate against
// the complete plan or repair before committing the assignment.
export function* roleChoices(task: Task, catalog: Catalog, options: Selection, tier?: string) {
  // A market still prices production competitively. Keep the configured
  // priority for planning, integration and inspection across strategies.
  if (!task.quality || options.mode !== 'fleet' || options.preferred) return;
  const policy = rolePolicy(catalog, task.role, task.cap);
  const ranking = task.ranking;
  if (!policy || !ranking) return;
  const start = tier ? policy.models.indexOf(tier) : 0;
  if (start < 0) return;
  for (const preferred of policy.models.slice(start)) {
    if (!ranking.some(r => r.id === preferred && !r.reasons.length)) continue;
    const next = {...task};
    assignModels([next], catalog, {...options, preferred});
    if (next.model !== preferred) continue;
    next.ranking = ranking;
    next.excluded = ranking
      .filter(r => r.id !== preferred)
      .map(r => r.id + ' ' + (r.reasons.join('、') || '役割別の優先順'));
    next.reason = '役割別の優先順で、必要な能力とフリートの予算を満たすモデルを選びました。';
    yield next;
  }
}
