import type {Member} from '../../src/contracts/index.ts';
import {roleLabel} from '../../src/shared/roles.ts';
import {$, make} from '../dom.ts';
import {terminal, updateNode} from './cards.ts';
import {controlPoint, placeCards, route, type Boxes} from './layout.ts';
import {instanceGraph} from './observatory.ts';
import type {Card, Frame, Instruct, Route, Select, Selection} from './types.ts';

const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const svg = <Tag extends keyof SVGElementTagNameMap>(tag: Tag) =>
  document.createElementNS('http://www.w3.org/2000/svg', tag);
function packet(wire: SVGPathElement) {
  const dot = svg('circle'),
    motion = svg('animateMotion');
  dot.setAttribute('r', '3.6');
  dot.setAttribute('class', 'packet');
  motion.setAttribute('path', wire.getAttribute('d') ?? '');
  motion.setAttribute('dur', '0.68s');
  motion.setAttribute('begin', 'indefinite');
  dot.append(motion);
  $('packetGroup').append(dot);
  motion.beginElement?.();
  setTimeout(() => dot.remove(), 700);
}

export class Pipeline {
  private readonly select: Select;
  private readonly instruct: Instruct;
  private readonly observer: ResizeObserver;
  private pipes: Route[] = [];
  private structure: string | null = null;
  private owner: Record<string, string> = {};
  private readonly wires: Map<string, SVGPathElement> = new Map();

  constructor(select: Select, instruct: Instruct) {
    this.select = select;
    this.instruct = instruct;
    this.observer = new ResizeObserver(() => this.redrawPipes());
  }

  clear() {
    this.structure = null;
    this.pipes = [];
    this.wires.clear();
    this.observer.disconnect();
    for (const id of ['nodes', 'wireGroup', 'packetGroup', 'legend']) $(id).replaceChildren();
    delete $('graph').dataset.strategy;
    $('graph').dataset.label = 'FLEET / WAITING';
  }

  redrawPipes() {
    const rect = $('graph').getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    $('wires').setAttribute('viewBox', '0 0 ' + rect.width + ' ' + rect.height);
    const boxes: Boxes = {};
    for (const el of $('nodes').children) {
      const r = el.getBoundingClientRect();
      boxes[el.id.slice(5)] = {
        l: r.left - rect.left,
        r: r.right - rect.left,
        t: r.top - rect.top,
        b: r.bottom - rect.top,
        x: r.left - rect.left + r.width / 2,
        y: r.top - rect.top + 46
      };
    }
    const pins: DOMPoint[] = [];
    for (const [index, p] of this.pipes.entries()) {
      const path = route(p, boxes, index);
      const wire = this.wires.get(p.id)!;
      wire.setAttribute('d', path);
      $('track-' + p.id).setAttribute('d', path);
      const point = controlPoint(wire, boxes, pins);
      pins.push(point);
      for (const el of [$('pin-' + p.id), $('hit-' + p.id)]) {
        el.setAttribute('cx', String(point.x));
        el.setAttribute('cy', String(point.y));
      }
    }
  }

  build(nodes: Record<string, Card>, pipes: Route[], runtime: number) {
    this.observer.disconnect();
    $('packetGroup').replaceChildren();
    $('wireGroup').replaceChildren();
    $('nodes').replaceChildren();
    this.wires.clear();
    const roles = new Map<string, Member | undefined>();
    for (const n of Object.values(nodes)) {
      const el = terminal(n, this.select, this.instruct);
      $('nodes').append(el);
      if (n.role !== 'Result') roles.set(n.role, n.displayMember ?? n.instance);
      this.observer.observe(el);
    }
    if (runtime) placeCards(nodes);
    this.observer.observe($('graph'));
    $('legend').replaceChildren();
    for (const [role, instance] of [...roles].sort((a, b) => (b[1]?.count || 0) - (a[1]?.count || 0))) {
      const count = instance?.count;
      const item = make(
        'span',
        roleLabel(role) + (count ? ' ×' + count + (role !== instance.role ? ' 兼務' : '') : '')
      );
      item.dataset.role = role;
      if (count) item.dataset.count = String(count);
      item.dataset.group = instance?.group ?? '';
      if (count) item.title = roleLabel(role) + ' は ' + count + ' 個体です。兼務は1個体として集計します。';
      $('legend').append(item);
    }
    // A wide transparent track on a later wire must never intercept a
    // click on another wire's visible control. Paint all controls last.
    const controls = svg('g');
    for (const p of pipes) {
      const group = svg('g'),
        path = svg('path'),
        track = svg('path'),
        hit = svg('circle'),
        pin = svg('circle');
      path.id = 'wire-' + p.id;
      this.wires.set(p.id, path);
      path.setAttribute('marker-end', 'url(#arrow)');
      track.id = 'track-' + p.id;
      track.setAttribute('class', 'wire-track');
      hit.id = 'hit-' + p.id;
      hit.setAttribute('r', '10');
      hit.setAttribute('class', 'wire-hit');
      hit.setAttribute('role', 'button');
      hit.setAttribute('tabindex', '0');
      const desc = nodes[p.from].title + ' から ' + nodes[p.to].title + ' の通信 · ' + p.label;
      hit.setAttribute('aria-label', desc);
      const title = svg('title');
      title.textContent = desc;
      group.append(title);
      const choose = () => {
        const current = this.pipes.find(route => route.id === p.id);
        if (!current) return;
        const id = current.transfers.at(-1)?.pipeId;
        const part = current.parts.find(item => item.id === id) ?? current.parts[0];
        this.select(part.from, part.id);
      };
      group.addEventListener('click', choose);
      hit.addEventListener('click', choose);
      hit.append(title.cloneNode(true));
      for (const event of ['focus', 'blur', 'mouseenter', 'mouseleave'])
        hit.addEventListener(event, () => {
          path.classList.toggle('highlight', hit.matches(':focus,:hover'));
        });
      hit.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          choose();
        }
      });
      pin.id = 'pin-' + p.id;
      pin.setAttribute('r', '3.2');
      pin.setAttribute('class', 'pin');
      group.append(path, track);
      controls.append(hit, pin);
      $('wireGroup').append(group);
    }
    $('wireGroup').append(controls);
  }

  element(step: string) {
    return $('node-' + this.owner[step]);
  }

  render(frame: Frame, selection: Selection, fresh: ReadonlySet<number>, available: ReadonlySet<string>) {
    const {plan} = frame;
    const {cards: nodes, owner, routes: pipes} = instanceGraph(frame, selection);
    this.owner = owner;
    const structure = [
      plan.resolved,
      ...Object.values(nodes).map(n => [
        n.title,
        n.instance?.id,
        n.displayMember?.count ?? n.instance?.count,
        ...n.steps.map(step => step.id)
      ]),
      ...pipes.map(p => [p.id, p.label])
    ].join('|');
    this.pipes = pipes;
    if (this.structure !== structure) {
      this.structure = structure;
      this.build(nodes, pipes, plan.tasks.length);
    }
    const graph = $('graph');
    graph.dataset.strategy = plan.resolved;
    graph.dataset.design = plan.tasks.length ? '' : (plan.formation?.topology ?? '');
    graph.dataset.research = plan.searches ? (plan.researchOnly ? 'only' : 'withApp') : 'none';
    graph.toggleAttribute('data-review', !!nodes.review);
    graph.dataset.users = String(nodes.usability1?.instance?.count ?? 0);
    for (const item of $('legend').querySelectorAll<HTMLElement>('[data-count]')) {
      if (!item.dataset.role) continue;
      const count = frame.pool[item.dataset.role]?.length ?? 0;
      item.dataset.active = String(count);
      item.title = roleLabel(item.dataset.role) + ' は ' + item.dataset.count + ' 個体 · 稼働中 ' + count + ' 個体';
    }
    graph.dataset.copies = String(plan.searches || 0);
    graph.dataset.label =
      'FLEET / ' +
      (frame.current?.run_id.slice(0, 8) || 'PLAN') +
      ' · ' +
      plan.resolved.toUpperCase() +
      (plan.tasks.length
        ? plan.searches
          ? ' / WEB RESEARCH'
          : plan.features.compact || plan.resolved === 'single'
            ? ' / SEQUENTIAL'
            : ' / PARALLEL FAN-OUT'
        : ' / DESIGN ONLY');
    for (const n of Object.values(nodes)) updateNode(n, fresh, available);
    if (owner[selection.node]) selection.node = nodes[owner[selection.node]].step;
    this.redrawPipes();
    if (!fresh.size || reduced.matches) $('packetGroup').replaceChildren();
    for (const p of pipes) {
      const path = this.wires.get(p.id)!;
      const pin = $('pin-' + p.id);
      const hit = $('hit-' + p.id);
      const chosen = p.parts.some(part => part.id === selection.pipe);
      const active = p.transfers.some(x => fresh.has(x.e.seq));
      path.setAttribute(
        'class',
        'wire' +
          (p.dash ? ' dash' : '') +
          (p.transfers.length ? ' used' : '') +
          (active ? ' active' : '') +
          (chosen ? ' chosen' : '')
      );
      pin.classList.toggle('used', !!p.transfers.length);
      path.classList.toggle('highlight', hit.matches(':focus,:hover'));
      hit.setAttribute('aria-pressed', String(chosen));
      if (active && !reduced.matches) packet(path);
    }
  }
}
