import {$} from '../dom.ts';
import type {Card, Route} from './types.ts';

interface Box {
  l: number;
  r: number;
  t: number;
  b: number;
  x: number;
  y: number;
}
export type Boxes = Record<string, Box>;
type Point = Pick<DOMPoint, 'x' | 'y'>;
export function placeCards(cards: Record<string, Card>) {
  let row = 0;
  const line = (...ids: (string | null)[]) => {
    const present = ids.filter(id => id && cards[id]);
    if (!present.length) return;
    row++;
    for (const [i, id] of ids.entries()) if (id && cards[id]) $('node-' + id).style.gridArea = row + ' / ' + (i + 1);
  };
  const group = (ids: string[]) => {
    const members = ids.filter(id => id && cards[id]);
    if (members.length === 1) line(null, members[0]);
    else if (members.length === 2) line(members[0], null, members[1]);
    else line(...members);
  };
  line('observer', 'router', 'reporter');
  group(['research1', 'research2', 'research3']);
  if (cards.lead && !cards.ui && !cards.data && !cards.merge && !cards.review && !cards.advisor) {
    line('lead', 'reviewer', 'output');
    return;
  }
  line('ui', 'lead', 'data');
  const workers = Object.keys(cards).filter(id => /^worker\d+$/.test(id));
  for (let i = 0; i < workers.length; i += 3) group(workers.slice(i, i + 3));
  group(Object.keys(cards).filter(id => /^tool(?:Maker|Verifier)\d+$/.test(id)));
  line('advisor', 'merge', 'review');
  group(['usability1', 'usability2', 'usability3']);
  line(null, 'reviewer', 'output');
}

// Connect the outside edges of measured cards. Longer paths use the gaps
// between columns and rows, even when the upper card is the recipient.
export function route(pipe: Route, boxes: Boxes, index: number) {
  const a = boxes[pipe.from],
    b = boxes[pipe.to];
  const all = Object.values(boxes);
  const dx = a.x < b.x ? 1 : -1;
  const gap = 10 + (index % 3) * 6;
  const side = (box: Box, d: number) => (d > 0 ? box.r : box.l);
  const path = (points: number[][]) => 'M' + points.map(p => p.join(' ')).join(' L');
  if (a.t === b.t) {
    const blocked = all.some(c => c.t === a.t && c.x > Math.min(a.x, b.x) && c.x < Math.max(a.x, b.x));
    if (!blocked) {
      const y = Math.min(a.y, b.y) + (dx === 1 ? 0 : 18);
      return path([
        [side(a, dx), y],
        [side(b, -dx), y]
      ]);
    }
    return path([
      [a.x, a.t],
      [a.x, a.t - 12],
      [b.x, b.t - 12],
      [b.x, b.t]
    ]);
  }
  const down = a.t < b.t;
  const [high, low] = down ? [a, b] : [b, a];
  const blocked = all.some(c => c.t > high.t && c.t < low.t && c.x === high.x);
  const d = high.x === low.x ? (down ? 1 : -1) : Math.sign(low.x - high.x);
  const offset = (down ? 1 : -1) * (12 + (index % 3) * 11);
  const bend = low.t - gap;
  let points;
  if (high.x === low.x && !blocked) {
    points = [
      [high.x + offset, high.b],
      [low.x + offset, low.t]
    ];
  } else if (high.x === low.x) {
    const x = side(high, d),
      lane = x + d * (7 + (index % 3) * 4);
    points = [
      [x, high.y],
      [lane, high.y],
      [lane, low.y],
      [side(low, d), low.y]
    ];
  } else if (all.some(c => c.t > high.t && c.t < low.t)) {
    const x = side(high, d),
      lane = x + d * gap;
    points = [
      [x, high.y + 18],
      [lane, high.y + 18],
      [lane, bend],
      [low.x + offset, bend],
      [low.x + offset, low.t]
    ];
  } else {
    points = [
      [high.x + offset, high.b],
      [high.x + offset, bend],
      [low.x + offset, bend],
      [low.x + offset, low.t]
    ];
  }
  return path(down ? points : points.reverse());
}

export function controlPoint(wire: SVGPathElement, boxes: Boxes, pins: Point[]) {
  const length = wire.getTotalLength();
  const cards = Object.values(boxes);
  const clear = (p: Point, gap: number) =>
    pins.every(q => Math.hypot(q.x - p.x, q.y - p.y) >= 22) &&
    cards.every(b => p.x <= b.l - gap || p.x >= b.r + gap || p.y <= b.t - gap || p.y >= b.b + gap);
  // Search outwards from the midpoint. Long mobile routes can share a
  // narrow lane, leaving only a small opening between adjacent rows.
  for (const gap of [10, 5]) {
    for (let delta = 0; delta <= length / 2; delta += 6) {
      for (const d of delta ? [delta, -delta] : [0]) {
        const p = wire.getPointAtLength(length / 2 + d);
        if (clear(p, gap)) return p;
      }
    }
  }
  return wire.getPointAtLength(length / 2);
}
