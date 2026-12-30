import {z} from 'zod';
import type {Confirmation, Observation, Operation, ToolKind, Writer} from './contract.ts';
import type {Routes} from './plan.ts';

export const operationName = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,100}$/);
export const operation = z.strictObject({name: operationName, argumentsJson: z.string().max(7000)});

// Compare the operation actually dispatched. Object order and whitespace are
// irrelevant, but array order, types and text are significant.
export function normalize(input: Operation): Operation | undefined {
  if (Buffer.byteLength(input.argumentsJson) > 7000) return;
  const visit = (v: unknown, level = 0): unknown => {
    if (level > 8) throw Error();
    if (Array.isArray(v)) return v.map(x => visit(x, level + 1));
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.entries(v)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, x]) => {
            if (['__proto__', 'constructor', 'prototype'].includes(k)) throw Error();
            return [k, visit(x, level + 1)];
          })
      );
    }
    if (typeof v === 'number' && (!Number.isFinite(v) || Math.abs(v) > Number.MAX_SAFE_INTEGER)) throw Error();
    return v;
  };
  try {
    const value: unknown = JSON.parse(input.argumentsJson);
    if (!value || Array.isArray(value) || typeof value !== 'object') return;
    const argumentsJson = JSON.stringify(visit(value));
    if (Buffer.byteLength(argumentsJson) > 7000) return;
    return {name: input.name, argumentsJson};
  } catch {
    return;
  }
}

export function proven(writer: Writer, ticket: string, target: string, call: Operation, from: number, to: number) {
  try {
    const proof = writer.lookup(ticket);
    if (
      !proof ||
      proof.committed !== true ||
      proof.ticket !== ticket ||
      proof.actor !== writer.principal ||
      proof.target !== target
    )
      return false;
    if (!Number.isFinite(proof.at) || proof.at < from || proof.at > to) return false;
    const entry = operation.safeParse(proof.action);
    const action = entry.success && normalize(entry.data);
    return !!action && key(action) === key(call);
  } catch {
    return false;
  }
}

export function key(action: Operation) {
  return JSON.stringify([action.name, action.argumentsJson]);
}

export interface Change {
  call: Operation;
  rule: Confirmation;
}

// Validate the exact operation and read at both preparation and execution.
// A capability listed by name is only an upper bound on approval.
export function resolveCheck(
  call: Operation,
  grant: Writer,
  allowed: ReadonlyMap<string, ToolKind>,
  routes: Routes | undefined,
  phase?: 'prepare' | 'execute'
): Confirmation | undefined {
  if (routes && !routes.get(call.name)?.size) return;
  const raw = grant.approve({...call}, phase);
  if (!raw || !raw.target?.trim() || !['perform', 'ensure'].includes(raw.mode) || typeof raw.matches !== 'function')
    return;
  const params = operation.safeParse(raw.read);
  const probe = params.success ? normalize(params.data) : undefined;
  if (!probe || allowed.get(probe.name) !== 'read' || (routes && !routes.get(call.name)?.has(probe.name))) return;
  return {...raw, read: probe};
}

export function matches(rule: Confirmation, result: Observation) {
  if (!result.ok || result.truncated || !result.data.trim()) return;
  try {
    return rule.matches(result.data);
  } catch {
    return;
  }
}
