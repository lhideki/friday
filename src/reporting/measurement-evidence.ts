import type {DocumentEvidence} from './document-design.ts';

// Keep the subject, amount and unit together. Never copy new source material
// into the prompt or treat the output of a calculation as a new source.
interface Fact {
  label: string;
  start: number;
  approximate: boolean;
  annotation?: string;
  explicit: boolean;
  amount: string;
  unit: string;
  continuation: string;
  per?: string;
  raw: string;
}

function normalize(value: string) {
  return value
    .normalize('NFKC')
    .replaceAll('−', '-')
    .replace(/([+-])([¥$€£])/g, '$2$1')
    .replace(/(?<=\d),(?=\d{3}(?:\D|$))/g, '')
    .replace(/(?<=\d)[ \t]+(?=[十百千万億兆])/g, '')
    .replace(/(?<=[十百千万億兆])[ \t]+(?=[十百千万億兆円件人台個])/g, '')
    .trim();
}

// Keep an unrecognised unit ending for literal comparison. It must never
// turn a supported prefix into an operand (e.g. kgf into kg).
function unitContinuation(rest: string) {
  return (
    rest.match(/^(?:(?!です|でした|あり|ある|を|で|と|が|に|から|は|の)[\p{L}\d])+|^\s*[/·⋅^]\s*[\p{L}\d]*/u)?.[0] ?? ''
  );
}

function measures(value: string) {
  const text = normalize(value);
  const unit =
    '[十百千万億兆]*(?:店舗|店|円|ドル|件|名|人|時間|時|分|秒|年|月|日|個|台|回|冊|社|km|kg|cm|%)|[十百千万億兆]+';
  const pattern = new RegExp(
    '(?<![\\d.十百千万億兆])([¥$€£]?)([+-]?\\d+(?:\\.\\d+)?(?:[十百千万億兆]+\\d+(?:\\.\\d+)?)*)' +
      '(?:[ \\t]*(' +
      unit +
      '))?(?:[ \\t]*/[ \\t]*(' +
      unit +
      '|[\\p{L}]+))?',
    'giu'
  );
  const result: Fact[] = [];
  let end = 0;
  for (const match of text.matchAll(pattern)) {
    const before = text.slice(end, match.index);
    const prefix = before.trimEnd().replace(/約$/, '').trimEnd();
    const [raw, currency, amount, suffix, per] = match;
    // An ordinal in prose can be a step number. A labelled assignment is a
    // claim even if it has no unit. Keep signs and compound multipliers intact.
    if (!currency && !suffix && !/[=:]$/.test(prefix)) continue;
    const subject = prefix
      .replace(/(?:の値は|については|には|[=:はがの→(])$/, '')
      .trimEnd()
      .replace(/[」』"”]$/, '');
    const label = subject.match(/[\p{L}][\p{L}\d_-]{0,39}$/u)?.[0] ?? '';
    const rest = text.slice(match.index + raw.length);
    const annotation = rest.match(/^\s*\(([\p{L}][\p{L}\d_-]{0,39})\)/u)?.[1];
    const explicit = subject !== prefix || /^[a-z][\w-]*$/i.test(label) || /\s$/.test(before);
    result.push({
      label,
      start: match.index,
      approximate: before.trimEnd().endsWith('約'),
      annotation,
      explicit,
      amount,
      unit: currency + (suffix ?? ''),
      continuation: unitContinuation(rest),
      per,
      raw
    });
    end = match.index + raw.length;
  }
  return result;
}

export function factsFor(evidence: DocumentEvidence[]) {
  return evidence.flatMap(e => (e.excerpt ? measures(e.excerpt.replace(/\[\d+\]/g, ' ')) : []));
}

export function attributed(value: string, facts: Fact[], subjects: string[] = [], row?: string) {
  const names = subjects.map(normalize).filter(s => s && facts.some(f => f.label === s));
  if (row && !names.length && /^[\p{L}][\p{L}\d_-]{0,39}$/u.test(normalize(row)) && facts.some(f => f.label))
    names.push(normalize(row));
  const values = measures(value);
  if (names.length && /^[+-]?\d+(?:\.\d+)?$/.test(normalize(value)))
    return names.every(name => facts.some(f => f.label === name && f.amount === normalize(value) && !f.approximate));
  return values.every(q => {
    // Japanese prose may introduce a quoted label without a space. Keep the
    // label boundary, so that A cannot be taken from a longer name like AA.
    const exact = facts.some(f => f.label === q.label);
    const cited = exact
      ? undefined
      : facts.find(f => f.label && ['では', 'によると', 'は', 'が'].some(p => q.label.endsWith(p + f.label)));
    const label = cited?.label ?? (q.explicit || exact ? q.label : '');
    const tagged = q.annotation && (/^[a-z][\w-]*$/i.test(q.annotation) || facts.some(f => f.label === q.annotation));
    return facts.some(
      f =>
        f.amount === q.amount &&
        f.unit === q.unit &&
        f.continuation === q.continuation &&
        (!f.approximate || q.approximate) &&
        f.per === q.per &&
        (!label || label === f.label) &&
        (!tagged || q.annotation === f.label) &&
        names.every(name => name === f.label)
    );
  });
}

// A chart omits the quote, so the axis must carry the full original unit.
// A substring such as g inside kg would change the displayed magnitude.
export function chartUnit(quote: string, value: string, unit: string, excerpt: string) {
  if (!quote.includes(unit)) return false;
  const [q, extra] = measures(quote);
  if (extra || q?.approximate) return false;
  const full = q?.per ? q.unit + '/' + q.per : q?.unit;
  if (full && (q?.amount !== value || !normalize(unit).startsWith(full))) return false;
  // Check the boundary in the original excerpt as well as the quote.
  // This also handles literal units outside the prose vocabulary.
  const compact = (s: string) => normalize(s).replace(/[ \t]/g, '');
  const axis = compact(unit);
  const amount = /^[¥$€£]/.test(axis) ? axis[0] + value + axis.slice(1) : value + axis;
  const sample = compact(quote);
  const start = sample.indexOf(amount);
  if (start < 0) return false;
  const rest =
    sample.slice(start + amount.length) || excerpt.slice(excerpt.indexOf(quote) + quote.length).normalize('NFKC');
  return !unitContinuation(rest);
}

// Original quotes must select one whole, labelled operand. A substring of a
// number, a label borrowed from a different result, or an uncited source is
// not an operand. Only the small fixed set of operations below is permitted.
function operand(quote: unknown, evidence: DocumentEvidence[], facts: Fact[]) {
  if (typeof quote !== 'string' || !quote || quote.length > 160) return;
  const [q, extra] = measures(quote);
  const text = normalize(quote);
  if (!q?.label || extra || q.per || !text.endsWith(q.raw)) return;
  if (
    text
      .slice(0, -q.raw.length)
      .trimEnd()
      .replace(/約$/, '')
      .trimEnd()
      .replace(/[=:はが]$/, '')
      .trimEnd() !== q.label
  )
    return;
  const cited = evidence.some(({excerpt = ''}) => {
    for (let i = excerpt.indexOf(quote); i !== -1; i = excerpt.indexOf(quote, i + quote.length)) {
      if (!unitContinuation(excerpt.slice(i + quote.length).normalize('NFKC'))) return true;
    }
    return false;
  });
  if (!cited) return;
  return facts.find(
    f =>
      f.label === q.label &&
      f.unit === q.unit &&
      f.amount === q.amount &&
      f.approximate === q.approximate &&
      !f.continuation &&
      !f.per
  );
}

// Use integer fractions to check exact decimal results and rounding at the
// displayed precision. A rounded value must be explicitly marked approximate.
function decimal(value: string) {
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(value)) return;
  const [whole, fraction = ''] = value.split('.');
  if (whole.length > 16 || fraction.length > 6) return;
  return {n: BigInt(whole + fraction), d: 10n ** BigInt(fraction.length)};
}

const sameUnit = (u: string, v?: string) => u === v || (u === '店舗' && v === '店');
function matches(a: Fact, b: Fact, op: string, output: Fact, approximate: boolean) {
  if (a.continuation || b.continuation || ((a.approximate || b.approximate) && !approximate)) return false;
  const x = decimal(a.amount),
    y = decimal(b.amount),
    z = decimal(output.amount);
  if (!x || !y || !z || !a.unit || !b.unit || a.unit !== output.unit || a.per || b.per) return false;
  let n: bigint, d: bigint;
  if (op === '/') {
    if (y.n <= 0n || !sameUnit(b.unit, output.per)) return false;
    n = x.n * y.d;
    d = x.d * y.n;
  } else {
    if ((op !== '+' && op !== '-') || a.unit !== b.unit || output.per) return false;
    n = x.n * y.d + (op === '+' ? 1n : -1n) * y.n * x.d;
    d = x.d * y.d;
  }
  if (!approximate) return n * z.d === z.n * d;
  const magnitude = (n < 0n ? -n : n) * z.d;
  const rounded = (2n * magnitude + d) / (2n * d);
  return (n < 0n ? -rounded : rounded) === z.n;
}

interface Calculation {
  kind: string;
  heading: string;
  body: string;
  op?: string;
  inputs?: unknown[];
  assumption?: string;
}

// A standalone rate in an existing text section can be verified without a
// new contract only if the cited material determines its operands uniquely.
export function rateClaim(text: string, facts: Fact[]) {
  return measures(text).some(
    q => q.per && !facts.some(f => f.amount === q.amount && f.unit === q.unit && f.per === q.per)
  );
}

export function calculate(section: Calculation, evidence: DocumentEvidence[], facts: Fact[]) {
  const body = normalize(section.body);
  const [result, extra] = measures(body);
  if (!result || extra) return;
  const prefix = body.slice(0, body.indexOf(result.raw)).trimEnd();
  const suffix = body.slice(body.indexOf(result.raw) + result.raw.length);
  if (!/^(?:です)?。?$/.test(suffix)) return;
  const implicit = prefix.match(/^(.{2,100})と仮定した推定値は(?:約)?$/);
  if (!implicit && prefix && prefix !== '約') return;
  if (implicit && section.assumption !== undefined) return;
  const assumption = implicit ? implicit[1] : section.assumption;
  if (!assumption && /推定|見積|予測|推計|\bestimat|\bforecast/i.test(section.heading)) return;
  if (
    assumption !== undefined &&
    (typeof assumption !== 'string' ||
      !assumption.trim() ||
      assumption.length > 120 ||
      /\d|^(?:なし|不明|未定|none|unknown)$/i.test(normalize(assumption)))
  )
    return;
  let a: Fact | undefined, b: Fact | undefined, left: string, right: string;
  const op = section.op ?? '/';
  if (section.kind === 'text' && section.inputs === undefined && section.op === undefined && result.per) {
    const numerator = facts.filter(f => !f.per && f.unit === result.unit);
    const denominator = facts.filter(f => !f.per && sameUnit(f.unit, result.per));
    if (numerator.length !== 1 || denominator.length !== 1) return;
    [a] = numerator;
    [b] = denominator;
    if (!a.label || !b.label) return;
    const original = (f: Fact) =>
      f.label +
      ' ' +
      (f.approximate ? '約' : '') +
      f.raw.replace(/^\d+/, whole => whole.replace(/\B(?=(\d{3})+(?!\d))/g, ','));
    left = original(a);
    right = original(b);
  } else {
    const {inputs} = section;
    if (
      section.kind !== 'calculation' ||
      typeof section.op !== 'string' ||
      !Array.isArray(inputs) ||
      inputs.length !== 2 ||
      typeof inputs[0] !== 'string' ||
      typeof inputs[1] !== 'string'
    )
      return;
    [left, right] = [inputs[0], inputs[1]];
    a = operand(left, evidence, facts);
    b = operand(right, evidence, facts);
  }
  if (!a || !b || a.label === b.label || !matches(a, b, op, result, prefix.endsWith('約'))) return;
  if (facts.some(f => f.label === normalize(section.heading))) return;
  const note = implicit ? '' : assumption ? '推定値 (前提は' + assumption + ') ' : '算出値 ';
  const text = note + section.body.trim() + ' (' + left + ' ' + (op === '/' ? '÷' : op) + ' ' + right + ')';
  return {text, result, op, estimate: !!assumption};
}

export type VerifiedCalculation = NonNullable<ReturnType<typeof calculate>>;

// Check the result and its meaning before removing just that span from the
// source-only checks. Never append derived quantities to document evidence.
export function directClaims(value: string, verified: VerifiedCalculation[]) {
  if (!verified.length) return value;
  let text = normalize(value);
  for (const claim of measures(text).reverse()) {
    const supported = verified.some(({result, op, estimate}) => {
      if (
        claim.annotation ||
        claim.continuation ||
        claim.amount !== result.amount ||
        claim.unit !== result.unit ||
        claim.per !== result.per ||
        (result.approximate && !claim.approximate)
      )
        return false;
      const subject = claim.label.replace(/^で/, '');
      if (estimate) return /^(?:推定値?|推計値?|estimate)$/i.test(subject);
      if (!subject || /^(?:算出値|計算結果)$/.test(subject)) return true;
      if (op === '+') return /^(?:合計|総計|合算|total|sum)$/i.test(subject);
      if (op === '-') return /^(?:差|差分|差額|difference)$/i.test(subject);
      return /^(?:比率|単位あたり|単位当たり|rate|ratio)$/i.test(subject);
    });
    if (supported) text = text.slice(0, claim.start) + ' ' + text.slice(claim.start + claim.raw.length);
  }
  return text;
}
