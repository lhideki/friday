import type {Registry, RunEvent} from '../../src/contracts/index.ts';
import {roleLabel} from '../../src/shared/roles.ts';
import {artifact} from '../components/artifacts.ts';
import {$, jump, make, section} from '../dom.ts';
import {budgetPanel, joinPanel, observerPanel, userChecks} from './audit-details.ts';
import {effortPanel, reasoning, systemLabel} from './model-details.ts';
import {activity, apiLabel, eventLabel, usd} from './observatory.ts';
import type {FileActivity, Frame, Instruct, Pipe, Seek, Select, Selection, StepNode} from './types.ts';

function filesPanel(files: Omit<FileActivity, 'seq'>[], seek: Seek) {
  const panel = section('ARTIFACT / 読み書き');
  if (!files.length) panel.append(make('p', 'この時点の成果物はありません。', 'dim'));
  for (const file of files) {
    const {source} = file;
    const entry = make('div', '', 'artifact');
    entry.append(
      jump(
        eventLabel(source) + ' · ' + source.task + ' · 仕様 v' + source.rev + ' / 反復 ' + source.iteration + ' に移動',
        () => seek(source.seq)
      ),
      artifact(file)
    );
    panel.append(entry);
  }
  return panel;
}

function transferPanel(frame: Frame, pipe: Pipe, seek: Seek, select: Select) {
  const {nodes} = frame;
  const panel = section('TRANSFER / ' + pipe.label, 'transfer-detail');
  panel.append(make('strong', nodes[pipe.from].title + ' → ' + nodes[pipe.to].title));
  const owner = (id: string) => (nodes[id].instance ? 'agent/' + nodes[id].instance.id : 'process/' + id);
  const siblings = frame.pipes.filter(p => owner(p.from) === owner(pipe.from) && owner(p.to) === owner(pipe.to));
  if (siblings.length > 1) {
    const actions = make('div', '', 'node-actions');
    for (const p of siblings) {
      const source = nodes[p.from].task?.id ?? p.from,
        target = nodes[p.to].task?.id ?? p.to;
      const button = make('button', source + ' → ' + target + '(' + p.transfers.length + ' 件)', 'small');
      button.setAttribute('aria-pressed', String(p === pipe));
      button.onclick = () => select(p.from, p.id);
      actions.append(button);
    }
    panel.append(actions);
  }
  if (!pipe.transfers.length) panel.append(make('p', 'この時点までに転送記録はありません。'));
  for (const item of pipe.transfers.slice().reverse()) {
    const {e, files} = item;
    panel.append(
      jump(eventLabel(e) + ' · SEND / READ · 仕様 v' + e.rev + ' / 反復 ' + e.iteration, () => seek(e.seq, pipe.id))
    );
    panel.append(make('div', item.summary));
    const writers = new Set(files.map(f => eventLabel(f.source) + ' ' + f.source.task + ' / ' + f.source.agent));
    if (writers.size) panel.append(make('div', 'WRITE · ' + [...writers].join('、')));
    if (e.task) panel.append(make('div', 'READ · ' + e.task + ' / ' + e.agent));
  }
  return panel;
}

function focusPanel(focus: RunEvent) {
  const panel = section(eventLabel(focus) + ' · ' + activity(focus).action, 'transfer-detail');
  panel.append(
    make('div', focus.text),
    make('div', '仕様 v' + focus.rev + ' · 反復 ' + focus.iteration + ' · ' + (focus.ms / 1000).toFixed(3) + ' s')
  );
  if (focus.target) panel.append(make('div', '対象 ' + focus.target));
  if (focus.model)
    panel.append(
      make(
        'div',
        focus.model +
          (focus.system ? ' / ' + systemLabel(focus.system) : '') +
          (focus.effort ? ' · effort ' + focus.effort : '')
      )
    );
  if (focus.type === 'usage')
    panel.append(
      make(
        'div',
        'IN ' +
          focus.input +
          ' / OUT ' +
          focus.output +
          ' · ' +
          (focus.cost == null ? '—' : usd(focus.cost)) +
          (focus.latencyMs !== undefined ? ' · ' + focus.latencyMs + ' ms' : '')
      )
    );
  if (focus.remaining?.length) panel.append(make('div', '未完了 ' + focus.remaining.join(', ')));
  return panel;
}

export function inspect(
  frame: Frame,
  selection: Selection,
  taxonomy: Registry,
  seek: Seek,
  select: Select,
  available: ReadonlySet<string>,
  instruct: Instruct,
  ask: (id: string) => void
) {
  const {nodes, pipes, plan, current} = frame;
  const root = $('details');
  const pipe = pipes.find(p => p.id === selection.pipe);
  const node = nodes[pipe?.from || selection.node] || Object.values(nodes)[0];
  const key = [current?.run_id, current?.rev, node.id, pipe?.id, selection.event?.seq].join(':');
  const keep = root.dataset.key === key;
  const offset = keep ? root.scrollTop : 0;
  const open = keep && root.querySelector('details[open]');
  root.dataset.key = key;
  root.replaceChildren();
  root.dataset.role = node.role;
  const head = make('div', '', 'inspector-head');
  const t = node.task;
  head.append(
    make('div', pipe ? 'SELECTED PIPE' : t ? 'SELECTED AGENT / ' + t.id : 'SELECTED NODE / ' + node.role, 'eyebrow'),
    make('h3', node.title),
    make('p', node.description)
  );
  if (t && !pipe) {
    head.append(make('p', '個体 ID　' + (t.instance ?? t.agent) + '　必要能力　' + t.cap, 'sub'));
    if (node.officer?.role === 'Verifier') {
      head.append(make('p', '固定試験は端末内で実行し、Verifier がモデルで依頼と検査結果を照合します。', 'sub'));
    } else if (t.tool && !t.quality)
      head.append(make('p', 'この作業はローカルで実行し、LLM は呼び出しません。', 'sub'));
    if (t.primaryRole && t.primaryRole !== t.role) head.append(make('p', '兼務　' + roleLabel(t.role), 'sub'));
    if (t.cooperation)
      head.append(make('p', '編成上の役割　' + roleLabel(t.duty ?? t.role), 'sub'), make('p', t.cooperation, 'sub'));
  }
  root.append(head);
  if (node.officer && !pipe) {
    const opinion = frame.report?.opinions?.find(o => o.role === node.officer?.role);
    for (const c of node.officer.calls)
      head.append(
        make(
          'p',
          apiLabel(c.api) +
            ' · ' +
            c.model +
            (c.effort ? ' · effort ' + c.effort : '') +
            ' · 予約上限 ' +
            usd(c.ceiling),
          'sub'
        )
      );
    if (opinion) head.append(make('p', '反復 ' + opinion.iteration + ' の所見　' + opinion.note, 'reason'));
  }
  const instance = node.instance;
  if (!pipe && instance && instance.tasks.length > 1) {
    const group = make('div', '', 'node-actions');
    head.append(make('p', '同じ個体が担当する ' + instance.tasks.length + ' 工程です。', 'sub'), group);
    for (const step of Object.values(nodes).filter(n => n.instance?.id === instance.id && n.task)) {
      if (!step.task) continue;
      const button = make('button', step.task.id + ' ' + (step.task.perspective || step.task.name), 'small');
      button.setAttribute('aria-label', button.textContent + ' の詳細を表示');
      button.setAttribute('aria-pressed', String(step === node));
      button.onclick = () => select(step.id);
      group.append(button);
    }
  }
  const recordedOfficer = node.officer && node.feed.some(f => f.e?.role === node.officer?.role);
  if (
    !pipe &&
    frame.report &&
    (instance?.addressable || recordedOfficer || ['observer', 'reporter'].includes(node.id))
  ) {
    const role = node.officer?.role ?? (node.id === 'observer' ? 'Observer' : 'Reporter');
    const button = make('button', instance?.addressable ? 'この個体に質問' : role + ' に質問', 'small ask-member');
    button.setAttribute('aria-haspopup', 'dialog');
    button.onclick = () => ask(instance?.addressable ? 'agent:' + instance.id : role);
    head.append(button);
  }
  if (!pipe && instance?.addressable && available.has(instance.id)) {
    const actions = make('div', '', 'node-actions');
    const addTarget = (label: string, target: string) => {
      const button = make('button', label, 'small');
      button.setAttribute('aria-haspopup', 'dialog');
      button.onclick = () => instruct(node.id, target);
      actions.append(button);
    };
    addTarget('この個体に指示', instance.id);
    if (instance.count && instance.count > 1)
      addTarget(roleLabel(instance.role) + ' 全体に指示(' + instance.count + ')', 'role:' + instance.role);
    if (t?.duty && t.duty !== instance.role && available.has('role:' + t.duty))
      addTarget(roleLabel(t.duty) + ' に指示', 'role:' + t.duty);
    head.append(actions);
  }
  if (pipe) root.append(transferPanel(frame, pipe, seek, select));
  if (selection.event) root.append(focusPanel(selection.event));
  if (node.id === 'reporter' && frame.report && !pipe) {
    const panel = section('REPORTER / ' + frame.report.title);
    const open = make('button', 'レポートを開く', 'small');
    open.setAttribute('aria-haspopup', 'dialog');
    open.onclick = () => $('reportDialog').showModal();
    panel.append(make('p', frame.report.summary), make('p', frame.report.next), open);
    root.append(panel);
  }
  if (node.id === 'observer' && !pipe) root.append(observerPanel(frame, seek));
  const manager =
    plan.researchOnly || plan.resolved === 'single'
      ? node.id === 'router'
      : node.id === 'lead' || (instance && instance.id === nodes.lead?.instance?.id);
  if (!pipe && manager) root.append(budgetPanel(frame, seek, true));
  if (node.support && !pipe)
    root.append(node.support.simulatedUser ? userChecks(node.support) : make('p', node.support.note, 'reason'));
  if (t?.join && !pipe) {
    const panel = section('JOIN / 途中参加');
    if (node.joinEvent) panel.append(joinPanel(node.joinEvent, seek));
    else panel.append(make('p', '仕様 v' + t.join.rev + ' で参加　' + t.join.reason));
    panel.append(
      make('p', '担当　' + t.name + ' → ' + (t.join.targets ?? []).join(' + ')),
      make(
        'p',
        t.join.toolRequest
          ? '対象ツール　' + t.join.toolRequest.name + '(ソースは専用のデータベース表で管理します)'
          : '書込先　' + t.files.join('、')
      )
    );
    const {join} = t;
    const evidence = frame.observations.find(e => e.iteration === (join.iteration ?? 0) - 1 && e.rev === join.rev);
    if (t.join.evidence && evidence)
      panel.append(jump(eventLabel(evidence) + ' · 起点となった指摘', () => seek(evidence.seq)));
    root.append(panel);
  }
  if (t?.quality && !pipe) root.append(effortPanel(node, plan, seek));
  const metrics = make('div', '', 'inspector-metrics');
  for (const [label, value] of [
    ['TOKENS', (node.input + node.output).toLocaleString()],
    ['COST', usd(node.cost)]
  ]) {
    const mini = make('div', '', 'mini');
    mini.append(make('small', label), make('b', value));
    metrics.append(mini);
  }
  if (pipe) {
    const incoming = pipe.transfers.at(-1)?.files || [];
    if (incoming.length)
      root.append(
        filesPanel(
          incoming.map(f => ({...f, action: 'SEND'})),
          seek
        )
      );
  }
  root.append(reasoning(node, plan, taxonomy), metrics);
  if (open) root.querySelector('details')?.setAttribute('open', '');
  const feed = section('PUBLIC ACTIVITY / 公開可能な処理要約');
  for (const item of node.feed.slice().reverse()) {
    const row = make('div', '', 'detailtext');
    row.append(make('small', (item.e ? eventLabel(item.e) + ' · ' : '') + item.action), make('span', item.text));
    feed.append(row);
  }
  if (!node.feed.length) feed.append(make('p', 'イベント待機中 …', 'dim'));
  root.append(feed);
  if (!pipe) {
    const files = node.artifacts.slice().reverse();
    files.sort((a, b) => Number(b.name === 'preview.png') - Number(a.name === 'preview.png'));
    root.append(filesPanel(files, seek));
  }
  const routes = section('ROUTES / 通信経路');
  for (const p of pipes.filter(p => [p.from, p.to].includes(node.id))) {
    const from = nodes[p.from],
      to = nodes[p.to];
    const label = (n: StepNode) => n.title + (n.task ? ' ' + n.task.id : '');
    const internal = from.task && to.task && from.instance && from.instance.id === to.instance?.id;
    routes.append(
      jump(
        (internal ? '個体内　' + from.task?.id + ' → ' + to.task?.id : label(from) + ' → ' + label(to)) +
          ' · ' +
          p.transfers.length +
          ' 件',
        () => select(p.from, p.id)
      )
    );
  }
  const scope = section('TAXONOMY v' + plan.taxonomyVersion + ' / 分類・制約');
  scope.append(make('p', plan.category.map(id => taxonomy.concepts[id]?.name || id).join(' › ')));
  if (plan.formation) {
    const f = plan.formation;
    scope.append(
      make('p', '構造　' + taxonomy.structures[plan.resolved].name + ' · ' + taxonomy.topologies[f.topology].name),
      make('p', '協調　' + f.protocols.map(id => taxonomy.protocols[id].name).join(' / ')),
      make('p', '役割　' + f.roles.join(' / '))
    );
    if (f.research)
      scope.append(
        make(
          'p',
          'Researcher ' +
            (f.research.count ? '×' + f.research.count : '(必要時)') +
            ' → ' +
            f.research.recipient +
            (f.research.shared ? ' · 兼務' : '')
        )
      );
    if (plan.researchReason) scope.append(make('p', plan.researchReason, 'sub'));
  }
  if (t) {
    const cap = taxonomy.concepts[t.cap];
    scope.append(
      make('p', t.cap + ' · ' + cap.name + (cap.parent ? ' ⊂ ' + taxonomy.concepts[cap.parent].name : '')),
      make('p', cap.definition),
      make('p', '前提　' + (t.deps.join(' + ') || '命題') + ' → ' + t.files.join(', '))
    );
  }
  scope.append(make('p', plan.assumptions.join(' / ')), make('p', plan.constraints.join(' / ')));
  root.append(routes, scope);
  root.scrollTop = offset;
}
