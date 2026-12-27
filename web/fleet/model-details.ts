import type {Plan, Registry, RunEvent} from '../../src/contracts/index.ts';
import {jump, make, section} from '../dom.ts';
import {apiLabel, eventLabel, usd} from './observatory.ts';
import type {Seek, StepNode} from './types.ts';

type Effort = Pick<RunEvent, 'model' | 'system' | 'effort' | 'effortReason' | 'api'>;

export const systemLabel = (system?: string) =>
  (system === 'system1' ? 'System 1' : system === 'system2' ? 'System 2' : null) || '提供元の既定';
function effortLabel(task: Effort) {
  if (!task.model) return '未割当';
  return task.effort ?? (task.effortReason ? '提供元の既定' : '記録なし');
}

export function effortView(node: StepNode) {
  const call = node.calls.at(-1);
  const generation = call?.followup?.generation ?? call?.generation;
  const officer = node.officer?.calls.find(c => c.api !== 'decisions');
  if (officer) {
    const current = generation ?? officer;
    const state = call?.usage
      ? '精算済み'
      : generation
        ? '生成中'
        : node.feed.some(f => f.e?.type === 'role_skipped')
          ? '見送り'
          : '予定';
    return {current, state, trail: current.effort ?? '既定'};
  }
  const start = generation ?? (call?.start.type === 'start' && !call.start.calls ? call.start : undefined);
  const change = node.changes.at(-1);
  const switched = node.feed.findLast(f => f.e?.type === 'model_change')?.e;
  const applied =
    start &&
    start.seq > Math.max(change?.seq ?? 0, switched?.seq ?? 0) &&
    !['waiting', 'retry', 'improve'].includes(node.phase);
  const current: Effort = applied ? start : (node.task ?? {});
  if (applied && start.task === 'TOOLREVIEW')
    return {current, state: call?.usage ? '審査済み' : '審査中', trail: effortLabel(current)};
  const state = node.reusedFrom ? '再利用' : applied ? '指定済み' : '予定';
  const value = effortLabel(current);
  const trail = change ? (change.previousEffort ?? '既定') + ' → ' + value : value;
  return {state, current, trail};
}
export function reasoning(node: StepNode, plan: Plan, taxonomy: Registry) {
  const t = node.task;
  const box = section(t?.quality ? 'MODEL SELECTION / 選択根拠' : 'ROLE / 役割と根拠', 'reason');
  box.append(make('p', node.reason));
  if (t?.tool) {
    box.append(
      make('p', taxonomy.concepts[t.cap].definition),
      make('p', '必要な成果物　' + (t.needs?.join('、') || '命題と入力データ'), 'sub'),
      make('p', '出力　' + t.files.join('、'), 'sub')
    );
  }
  if (!t) {
    if (node.id === 'router') {
      for (const task of plan.tasks.filter(t => t.quality))
        box.append(
          make(
            'p',
            task.name +
              ' · ' +
              (task.models?.decision ? task.models.decision.model + ' → ' : '') +
              task.model +
              ' / ' +
              systemLabel(task.system) +
              ' · effort ' +
              effortLabel(task),
            'sub'
          )
        );
    }
    return box;
  }
  if (t.quality) {
    const selected = t.ranking?.find(r => r.id === t.model);
    const h = selected?.stats;
    const skill = taxonomy.modelSkills[t.skill ?? ''] || t.skill || t.name;
    if (node.instance)
      box.append(
        make(
          'p',
          '個体 ' +
            node.instance.id +
            ' · ' +
            node.instance.ordinal +
            '/' +
            node.instance.count +
            ' · 担当 ' +
            (node.instance.behavior ? node.instance.behavior + ' · ' : '') +
            node.instance.tasks.join(' + '),
          'sub'
        )
      );
    for (const message of t.instructions ?? []) box.append(make('p', '個別指示　' + message, 'sub'));
    const {decision, generation} = t.models ?? {};
    if (decision)
      box.append(make('p', 'System 1 · Decisions API · ' + decision.model + ' · ' + usd(decision.expected), 'sub'));
    box.append(
      make('p', systemLabel(t.system) + ' · ' + skill + ' · 予定 ' + usd(generation?.expected ?? t.cost), 'sub')
    );
    const refs = plan.attachments?.filter(f => t.requiredInputs?.includes(f.kind));
    if (refs?.length) box.append(make('p', '参照する添付　' + refs.map(f => f.name).join('、'), 'sub'));
    box.append(
      make(
        'p',
        h
          ? '選択時の実績　' + h.passed + '/' + h.count + ' 合格 · 平均 ' + h.avgMs + ' ms · 再試行 ' + h.retries
          : plan.catalog.live
            ? '初期評価 · この担当での実績なし'
            : '合成データによる選択',
        'sub'
      )
    );
    const list = make('details');
    const ranking = t.ranking ?? [];
    list.append(make('summary', '候補の比較(' + (ranking.length || t.excluded?.length || 0) + '件)'));
    for (const r of [...ranking].sort(
      (a, b) => Number(!!a.reasons.length) - Number(!!b.reasons.length) || a.mismatch - b.mismatch || a.score - b.score
    )) {
      const why =
        r.reasons.join('、') ||
        (r.id === t.model
          ? '採用'
          : plan.config.mode !== 'fleet'
            ? '共通モデルの比較'
            : r.mismatch
              ? '応答方式の優先順'
              : '総合評価順');
      list.append(
        make(
          'p',
          r.id +
            ' · ' +
            why +
            (r.effort ? ' · effort ' + r.effort : '') +
            ' · ' +
            usd(r.cost) +
            (r.stats ? ' · ' + r.stats.passed + '/' + r.stats.count + ' 合格 · ' + r.stats.avgMs + ' ms' : ''),
          'sub'
        )
      );
    }
    if (!ranking.length) for (const text of t.excluded || []) list.append(make('p', text, 'sub'));
    box.append(list);
  }
  return box;
}

export function effortPanel(node: StepNode, plan: Plan, seek: Seek) {
  const panel = section('EFFORT / 推論量', 'effort-panel');
  const {state, current, trail} = effortView(node);
  const options = plan.catalog.models.find(m => m.id === current.model)?.efforts;
  const {decision, generation} = node.task?.models ?? {};
  if (decision) {
    panel.append(
      make('strong', 'System 1 · Decisions API'),
      make('p', decision.model + ' · effort 対象外'),
      make('p', '判定する観点　' + decision.focus, 'sub')
    );
  }
  if (generation)
    panel.append(
      make('strong', 'System 2 · ' + apiLabel(current.api ?? generation.api)),
      make('p', current.model ?? generation.model)
    );
  panel.append(make('strong', state + '　' + trail + (plan.catalog.live ? '' : '(モック)')));
  if (current.effortReason) panel.append(make('p', current.effortReason));
  if (options) panel.append(make('p', '自動選択の範囲　' + options.join(' / '), 'dim'));
  if (node.reusedFrom)
    panel.append(make('p', '仕様 v' + node.reusedFrom + ' の成果を再利用しました。追加の呼び出しはありません。'));
  for (const change of node.changes.toReversed()) {
    panel.append(jump(eventLabel(change) + ' · ' + change.text, () => seek(change.seq)));
  }
  for (const call of node.calls.toReversed()) {
    const {start, decision} = call;
    const entry = make('div', '', 'call-detail');
    if (decision) {
      const event = decision.skipped ?? decision.start;
      if (event) entry.append(jump(eventLabel(event) + ' · 判定 · ' + event.model, () => seek(event.seq)));
      const u = decision.usage,
        a = u?.assessment;
      if (decision.skipped) entry.append(make('p', decision.skipped.text, 'warn'));
      else if (u)
        entry.append(
          make('p', u.text + (a?.confidence != null ? ' 確信度 ' + Math.round(a.confidence * 100) + '%' : '')),
          make('p', '使用 ' + (u.cost == null ? '—' : usd(u.cost)) + ' · 入力 ' + u.input + ' tok', 'dim')
        );
    }
    for (const phase of call.followup ? [call, call.followup] : [call]) {
      const {generation, usage} = phase;
      if (!generation && start.type !== 'start') continue;
      const event = generation ?? start;
      entry.append(
        jump(eventLabel(event) + ' · 反復 ' + event.iteration + ' · effort ' + effortLabel(event), () =>
          seek(event.seq)
        ),
        make(
          'p',
          (event.task === 'TOOLREVIEW' ? 'ツール申請の審査 · ' : '') +
            event.model +
            ' · ' +
            (phase === call.followup ? 'シェル結果の確認の予約 ' : generation ? '生成の予約 ' : '作業の予約 ') +
            (event.cap == null ? '—' : usd(event.cap))
        )
      );
      if (usage)
        entry.append(
          make(
            'p',
            '使用 ' +
              (usage.cost == null ? '—' : usd(usage.cost)) +
              ' · 出力 ' +
              usage.output +
              ' tok' +
              (usage.reasoningTokens !== undefined ? '(うち推論 ' + usage.reasoningTokens + ' tok)' : '')
          )
        );
    }
    panel.append(entry);
  }
  return panel;
}
