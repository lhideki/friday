import {normalize, operationName} from '../tools/operations/checks.ts';
import type {Operation} from '../tools/operations/contract.ts';

const types = {
  text: 'string',
  string: 'string',
  integer: 'integer',
  int: 'integer',
  float: 'number',
  number: 'number',
  boolean: 'boolean'
} as const;
type Kind = (typeof types)[keyof typeof types];
type Input = {type: Kind | [Kind, 'null']; minimum?: number; maximum?: number};
type Fields = Record<string, Input>;
type Call = {name: string; arguments: string};
type Bound = [string, string, number, number];

export interface ReadFunctions {
  tools: {
    type: 'function';
    name: string;
    strict: true;
    description?: string;
    parameters: {type: 'object'; properties: Fields; required: string[]; additionalProperties: false};
  }[];
  bytes: number;
  // Encode one proposal for the ordinary session. Nothing is dispatched here.
  encode(calls: readonly Call[]): string | undefined;
}

const reserved = new Set(['__proto__', 'constructor', 'prototype']);
function parameters(signature: string, bounds: Bound[]) {
  const fields: Fields = Object.create(null);
  for (const part of signature.trim() ? signature.split(',') : []) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)(\?)?:(text|string|integer|int|float|number|boolean)$/.exec(part.trim());
    if (!match) return;
    const [, key, optional, type] = match;
    if (reserved.has(key) || Object.hasOwn(fields, key)) return;
    const kind = types[type as keyof typeof types];
    fields[key] = {type: optional ? [kind, 'null'] : kind};
  }
  for (const [, key, minimum, maximum] of bounds) {
    const field = fields[key];
    if (!field || (Array.isArray(field.type) ? field.type[0] : field.type) !== 'integer') return;
    Object.assign(field, {minimum, maximum});
  }
  return fields;
}

// Compare decimal value, allowing equivalent exponent notation and trailing
// zeroes. A rounded number must not turn an out-of-range input into a valid one.
function decimal(text: string) {
  const [part, power = '0'] = text.toLowerCase().split('e');
  const [integer, fraction = ''] = part.replace(/^-/u, '').split('.');
  const digits = (integer + fraction).replace(/^0+/u, '');
  if (!digits) return '0';
  const significant = digits.replace(/0+$/u, '');
  return (
    (part.startsWith('-') ? '-' : '') +
    significant +
    'e' +
    (Number(power) - fraction.length + digits.length - significant.length)
  );
}

// Flat, explicitly typed parameters only. Inspect the original JSON before
// canonicalizing, since a repeated key (including an escaped one) would be
// lost by JSON.parse. A colon inside a string is not a member separator.
function readArguments(raw: string, fields: Fields) {
  if (typeof raw !== 'string' || raw.length > 3400 || Buffer.byteLength(raw) > 7000) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw, (_key, value: unknown, context?: {source?: string}) => {
      if (
        typeof value === 'number' &&
        (!context?.source || !Number.isFinite(value) || decimal(context.source) !== decimal(JSON.stringify(value)))
      )
        throw Error();
      return value;
    });
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  const entries = Object.entries(parsed);
  if (entries.length !== Object.keys(fields).length) return;
  let members = 0;
  for (const token of raw.matchAll(/"(?:[^"\\]|\\.)*"\s*:?/gu)) if (token[0].endsWith(':')) members++;
  if (members !== entries.length) return;
  const args: Record<string, unknown> = Object.create(null);
  for (const [key, value] of entries) {
    if (!Object.hasOwn(fields, key)) return;
    const {type, minimum, maximum} = fields[key];
    if (value === null && Array.isArray(type)) continue;
    const kind = Array.isArray(type) ? type[0] : type;
    if (kind === 'string') {
      if (typeof value !== 'string' || !value.isWellFormed()) return;
    } else if (kind === 'boolean') {
      if (typeof value !== 'boolean') return;
    } else {
      if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) return;
      if (kind === 'integer' && !Number.isSafeInteger(value)) return;
      if ((minimum !== undefined && value < minimum) || (maximum !== undefined && value > maximum)) return;
    }
    args[key] = value;
  }
  return JSON.stringify(args);
}

// Translate only the currently displayed read menu. Replacing it must
// preserve every function, hint and bound within the same byte allowance.
export function readFunctions(
  menu: string[][],
  bounds: Bound[] | undefined,
  defaults: unknown,
  sizing: unknown
): ReadFunctions | undefined {
  const tools: ReadFunctions['tools'] = [];
  const schemas = new Map<string, Fields>();
  const rest: string[][] = [];
  for (const [kind, name, signature, ...notes] of menu) {
    if (kind !== 'read') {
      if (kind !== 'describe') return;
      rest.push([kind, name, signature, ...notes]);
      continue;
    }
    if (
      !operationName.safeParse(name).success ||
      name.length > 64 ||
      schemas.has(name) ||
      reserved.has(name) ||
      typeof signature !== 'string'
    )
      return;
    const properties = parameters(signature, bounds?.filter(([tool]) => tool === name) ?? []);
    if (!properties) return;
    schemas.set(name, properties);
    const description = notes.join('\n');
    if (description.length > 1024) return;
    tools.push({
      type: 'function',
      name,
      strict: true,
      ...(description && {description}),
      parameters: {
        type: 'object',
        properties: structuredClone(properties),
        required: Object.keys(properties),
        additionalProperties: false
      }
    });
  }
  if (!tools.length) return;
  const bytes = Buffer.byteLength(JSON.stringify({tools, rest, readDefaults: defaults, readSizing: sizing}));
  if (bytes > 18000) return;
  return {
    tools,
    bytes,
    encode(calls) {
      if (!Array.isArray(calls) || calls.length < 1 || calls.length > 3) return;
      const actions: Operation[] = [];
      for (const call of calls) {
        if (
          !call ||
          !Object.hasOwn(call, 'name') ||
          !Object.hasOwn(call, 'arguments') ||
          Object.keys(call).length !== 2
        )
          return;
        const fields = schemas.get(call.name);
        if (!fields) return;
        const argumentsJson = readArguments(call.arguments, fields);
        if (!argumentsJson) return;
        const action = normalize({name: call.name, argumentsJson});
        if (!action || action.argumentsJson.length > 3400) return;
        actions.push(action);
      }
      return JSON.stringify({outcome: 'next', actions, extension: [], focus: [], sources: []});
    }
  };
}
