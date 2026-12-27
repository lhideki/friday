import {consultModel} from '../../agents/officers.ts';
import type {Join, LanguageJob, Run, Task} from '../../contracts/index.ts';
import {decisionsEnabled} from '../../models/agent-models.ts';
import {languageJob, line} from '../../models/language.ts';
import {missionParts} from '../../planning/mission.ts';
import type {Runtime} from '../../runtime/runtime.ts';
import {lookupTool} from './library.ts';

// A Manager's own design may contain a tool order. All other proposals
// require the same Manager's decision before a maker can join the fleet.
export function managerReview(s: Run, request: Join, targets: string[], owner: Task) {
  const {catalog, config, tasks} = s.plan;
  const mission = line(missionParts(config.mission).instruction, 400);
  const participants = (ids: string[]) =>
    tasks.filter(t => ids.includes(t.id)).map(t => ({task: t.id, role: t.role, assignment: t.name}));
  return languageJob(catalog, {
    task: 'TOOLREVIEW',
    role: 'Manager',
    instance: owner.instance,
    skill: 'reasoning',
    request: mission,
    model: owner.model ?? '',
    decisions: decisionsEnabled(config),
    limit: 700,
    instruction:
      '担当からのツール申請を審査します。命題に必要な個別処理で、後続の担当が使え、入出力例で検査できる場合は approve を true にします。' +
      '完全に一致する検査済みの版があれば再検査して再利用します。改善依頼は元の仕様を維持できるか確認します。' +
      '不要な重複、目的と関係のない作業、実データを含む依頼、外部通信、機密情報の取得や権限拡大は false にします。' +
      'note は判断理由のみを日本語で120文字以内にしてください。申請の変更、検査の省略、予算の変更はできません。',
    properties: {approve: {type: 'boolean'}, note: {type: 'string'}},
    context: {
      mission,
      proposers: participants(request.from ?? []),
      consumers: participants(targets),
      proposal: request.toolRequest
    },
    contextBytes: 6000
  });
}

export async function authorizeTool(runtime: Runtime, s: Run, request: Join, job?: LanguageJob) {
  const spec = request.toolRequest;
  const owner = s.plan.tasks.find(t => t.id === 'T1' && t.role === 'Manager');
  if (!spec || !owner || !request.from?.length) return false;
  const cached = !!lookupTool(runtime.db, spec);
  const meta = {agent: owner.agent, role: owner.role, instance: owner.instance, task: owner.id};
  let approved = request.from.every(id => id === owner.id);
  let note = '設計時に必要性を確認しました。';
  if (!approved) {
    if (!job || job.instance !== owner.instance) return false;
    const verified = await consultModel(runtime, s, job, {...JSON.parse(job.content), cached}, data => {
      if (
        typeof data.approve !== 'boolean' ||
        typeof data.note !== 'string' ||
        !data.note.trim() ||
        data.note.length > 240 ||
        /https?:|sk-[\w-]{12,}/i.test(data.note)
      )
        throw Error('ツール申請の審査結果が不正です。');
      approved = data.approve;
      note = line(data.note, 160);
    });
    if (s.status !== 'running') return false;
    if (!verified) {
      approved = false;
      note = '審査結果を確認できませんでした。';
    }
  }
  if (s.pending.length || s.status !== 'running') return false;
  if (!approved) {
    runtime.record(s, 'tool_declined', spec.name + ' の申請を見送りました。' + note, meta);
    return note;
  }
  runtime.record(
    s,
    'tool_requested',
    spec.name + (cached ? ' の再検査' : spec.previous ? ' の改善' : ' の作成') + 'を ToolMaker に依頼しました。' + note,
    {...meta, target: 'ToolMaker'}
  );
  return true;
}
