import {roleLabel} from '../../src/shared/roles.ts';
import {artifact} from '../components/artifacts.ts';
import {$, make} from '../dom.ts';
import {effortView, systemLabel} from './model-details.ts';
import {fileUrl, usd} from './observatory.ts';
import type {Card, Instruct, Select} from './types.ts';

function part(el: HTMLElement, selector: string) {
  const child = el.querySelector<HTMLElement>(selector);
  if (!child) throw new Error('カード内の要素がありません。 ' + selector);
  return child;
}
const phases: Record<string, string> = {
  waiting: 'WAIT',
  running: '● RUN',
  done: '✓ DONE',
  failed: 'FAIL',
  blocked: 'HOLD',
  paused: 'PAUSE',
  stopped: 'STOP',
  retry: '↺ RETRY',
  improve: '↑ IMPROVE'
};

export function terminal(node: Card, select: Select, instruct: Instruct) {
  const el = make('div', '', 'node');
  el.id = 'node-' + node.id;
  const inspect = make('button', '', 'node-select');
  inspect.onclick = () => select(el.dataset.step ?? node.step);
  const direct = make('button', '指示', 'node-instruct');
  direct.setAttribute('aria-haspopup', 'dialog');
  direct.onclick = () => instruct(el.dataset.step ?? node.step, el.dataset.instance ?? '');
  const head = make('div', '', 'node-header');
  const title = make('div');
  title.append(make('span', '', 'node-title'), make('span', '', 'node-behavior'));
  head.append(title, make('span', '', 'state'));
  const member = make('div', '', 'node-member');
  member.append(make('div', '', 'instance-line'), direct);
  const steps = make('div', '', 'node-steps');
  steps.hidden = node.steps.length < 2;
  if (!steps.hidden) {
    steps.setAttribute('role', 'group');
    steps.setAttribute('aria-label', node.instance?.id + ' の工程');
    for (const n of node.steps) {
      const button = make('button', '', 'step-choice');
      button.type = 'button';
      button.dataset.step = n.id;
      button.onclick = () => select(n.id);
      steps.append(button);
    }
  }
  el.append(
    inspect,
    make('div', '', 'bar'),
    head,
    member,
    steps,
    make('span', '', 'node-model'),
    make('div', '', 'decision-line'),
    make('div', '', 'effort-line'),
    make('div', '', 'feed'),
    make('div', '', 'attachment'),
    make('div', '', 'node-foot')
  );
  return el;
}

export function updateNode(node: Card, fresh: ReadonlySet<number>, available: ReadonlySet<string>) {
  const el = $('node-' + node.id);
  const {selected, steps} = node;
  const instance = node.displayMember ?? node.instance;
  const running = steps.find(n => n.phase === 'running');
  const shown = steps.find(n => n.id === node.step);
  el.className = 'node ' + (running?.phase ?? node.phase) + (selected ? ' selected' : '');
  el.dataset.role = node.role;
  el.dataset.group = instance?.group ?? '';
  el.dataset.step = node.step;
  el.toggleAttribute('data-active', !!node.active);
  const inspect = part(el, '.node-select');
  inspect.setAttribute('aria-pressed', String(selected));
  const direct = part(el, '.node-instruct');
  direct.hidden = !instance?.addressable || !available.has(instance.id);
  if (instance && !direct.hidden) direct.setAttribute('aria-label', instance.id + ' に指示');
  part(el, '.node-title').textContent = node.title;
  const behavior = part(el, '.node-behavior');
  behavior.hidden = !instance?.behavior;
  behavior.textContent = instance?.behavior ? '担当　' + instance.behavior : '';
  const identity = part(el, '.instance-line');
  identity.hidden = !instance;
  if (instance) {
    if (node.instance) el.dataset.instance = instance.id;
    else delete el.dataset.instance;
    el.dataset.count = String(instance.count);
    const label = instance.role + ' ' + instance.ordinal + '/' + instance.count;
    const badge = make('span', label, 'member-badge');
    identity.replaceChildren(
      badge,
      make(
        'span',
        instance.example
          ? '編成例'
          : instance.id + (steps.length > 1 ? ' · ' + steps.length + ' 工程を兼務' : ' · ' + instance.tasks.join(' + '))
      )
    );
    if (node.task?.duty && node.task.duty !== instance.role)
      identity.append(make('span', '兼務　' + roleLabel(node.task.duty)));
    else if (node.task?.role !== instance.role && node.task?.role)
      identity.append(make('span', '兼務　' + roleLabel(node.task.role)));
    if (node.task?.join || node.task?.parallelFor) identity.append(make('span', '途中参加', 'joined-badge'));
    if (running?.active && running.task) identity.append(make('span', '稼働中 ' + running.task.id, 'active-badge'));
    identity.title =
      '個体 ID　' + instance.id + '　同じ役割の ' + instance.count + ' 個体のうち ' + instance.ordinal + ' 番目';
    for (const [index, button] of [...el.querySelectorAll<HTMLButtonElement>('.step-choice')].entries()) {
      const step = steps[index];
      if (!step.task) continue;
      const name = step.task.id + ' ' + (step.task.perspective || step.task.name);
      button.textContent = name;
      button.dataset.phase = step.phase;
      button.setAttribute('aria-pressed', String(step === shown));
      button.title = name + ' · ' + phases[step.phase] + ' · ' + step.description + ' · ' + usd(step.cost);
    }
  } else {
    delete el.dataset.instance;
    delete el.dataset.count;
    identity.replaceChildren();
  }
  const decision = part(el, '.decision-line');
  const binding = node.task?.models?.decision ?? node.officer?.calls.find(c => c.api === 'decisions');
  decision.hidden = !binding;
  decision.replaceChildren();
  if (binding) {
    const call = node.calls.at(-1)?.decision;
    const result = call?.usage?.assessment;
    const status = node.reusedFrom
      ? '再利用'
      : ['waiting', 'retry', 'improve'].includes(node.phase)
        ? '予定'
        : call?.skipped || node.feed.some(f => f.e?.type === 'role_skipped' && node.officer?.role === 'Router')
          ? '見送り'
          : result?.status === 'refused'
            ? '拒否'
            : result?.status === 'invalid'
              ? '既定'
              : result?.apply
                ? '重点確認'
                : result
                  ? '判定済み'
                  : !call?.start
                    ? '予定'
                    : node.phase === 'running'
                      ? '判定中'
                      : '未精算';
    decision.append(make('span', 'System 1'), make('b', call?.start?.model ?? binding.model), make('span', status));
    decision.title =
      'Decisions API · ' + (binding.focus ?? '根拠の整合性') + ' · ' + (result?.text ?? binding.effortReason ?? '判定');
  }
  const effort = part(el, '.effort-line');
  effort.hidden = !node.task?.quality && !node.officer?.calls.some(c => c.api !== 'decisions');
  effort.replaceChildren();
  if (!effort.hidden) {
    const {current, state, trail} = effortView(node);
    effort.classList.toggle('changed', node.changes.length > 0);
    const detail = make('span', '', 'generation-detail');
    detail.append(
      make('b', current.model ?? '未割当', 'generation-model'),
      ' ',
      make('b', 'effort ' + trail, 'effort-value')
    );
    effort.append(make('span', systemLabel(current.system ?? 'system2')), detail, make('span', state));
    effort.title = current.effortReason || '';
  }
  inspect.setAttribute(
    'aria-label',
    node.title +
      ' の詳細 · ' +
      (instance ? identity.title + ' · ' : '') +
      node.description +
      ' · ' +
      [...decision.children, ...effort.children].map(e => e.textContent + ' · ').join('') +
      phases[node.phase] +
      (running?.task && running !== shown ? ' · ' + running.task.id + ' 稼働中' : '')
  );
  const model = part(el, '.node-model');
  const heading = steps.length > 1 && node.task ? node.task.perspective || node.task.name : instance?.behavior;
  const prefix = heading + ' · ';
  model.hidden = node.description === heading;
  model.textContent = node.description.startsWith(prefix) ? node.description.slice(prefix.length) : node.description;
  model.title = model.textContent;
  const completed = steps.filter(n => n.phase === 'done').length;
  part(el, '.state').textContent = running
    ? '● RUN'
    : steps.length > 1 &&
        completed &&
        completed < steps.length &&
        !steps.some(n => ['failed', 'retry', 'improve', 'stopped'].includes(n.phase))
      ? completed + '/' + steps.length + ' 完了'
      : phases[node.phase];
  const feed = part(el, '.feed');
  feed.replaceChildren();
  for (const {e, action, text} of node.feed.slice(-3)) {
    const row = make('div', '', 'feedline ' + action.toLowerCase());
    row.append(make('b', action), make('span', text, e && fresh.has(e.seq) ? 'fresh' : ''));
    row.title = text;
    feed.append(row);
  }
  if (!node.feed.length) feed.append(make('div', 'イベント待機中 …', 'none'));
  const pane = part(el, '.attachment');
  const file =
    !['lead', 'router'].includes(node.step) &&
    (node.artifacts.findLast(f => f.name === 'preview.png') ||
      node.artifacts.find(f => f.action === 'WRITE') ||
      node.artifacts.at(-1));
  const key = file ? file.action + fileUrl(file) : '';
  if (pane.dataset.key !== key) {
    pane.dataset.key = key;
    pane.replaceChildren();
    const ratings = node.support?.checks?.flatMap(c => (c.fuzzy ? [c.fuzzy] : []));
    if (ratings?.length) {
      const summary = make('div', '', 'node-ratings');
      for (const f of ratings) {
        const label = make('label', f.aspect);
        const meter = make('meter');
        meter.max = 100;
        meter.value = f.score;
        label.append(make('b', f.score + ' 点'), meter);
        label.title = f.label + '　' + f.evidence;
        summary.append(label);
      }
      summary.append(make('small', '模擬評価 · 詳細で根拠を確認できます。'));
      pane.append(summary);
    } else if (file) pane.append(artifact(file, true));
  }
  const foot = part(el, '.node-foot');
  foot.replaceChildren(
    make('span', (node.input + node.output).toLocaleString() + ' tok'),
    make('span', steps.length > 1 ? '個体合計' : node.task?.id || ''),
    make('span', usd(node.cost))
  );
}

// Place the actual roster. Missing or shared stages consume no grid cell.
// A one-column layout uses the same vertices and the measured wire router.
