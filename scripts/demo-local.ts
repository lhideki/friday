import {parseArgs} from 'node:util';
import {z} from 'zod';
import {localActions} from '../src/agents/local-actions.ts';
import {explainOperations} from '../src/runtime/local-operations.ts';
import {Runtime} from '../src/runtime/runtime.ts';
import type {OperationProof} from '../src/tools/operations/contract.ts';

const toggle = z.enum(['on', 'off']);
const options = z.strictObject({
  strategy: z.enum(['single', 'hierarchical']).default('single'),
  initial: toggle.default('off'),
  mode: z.enum(['read', 'ensure', 'perform']).default('ensure'),
  target: toggle.optional(),
  calls: z.enum(['1', '2', '3']).transform(Number).optional(),
  external: z.boolean().default(false)
});

function parse(args: string[]) {
  const {values, tokens} = parseArgs({
    args,
    tokens: true,
    options: {
      strategy: {type: 'string'},
      initial: {type: 'string'},
      mode: {type: 'string'},
      target: {type: 'string'},
      calls: {type: 'string'},
      external: {type: 'boolean'}
    }
  });
  const keys = tokens.filter(t => t.kind === 'option').map(t => t.name);
  const result = options.parse(values);
  if (
    new Set(keys).size !== keys.length ||
    (result.mode === 'read' && (result.target || (result.calls ?? 1) > 1)) ||
    (result.external && result.mode !== 'perform')
  )
    throw Error();
  return result;
}

export async function demoLocal(args: string[]) {
  const {strategy, initial, mode, target = 'on', external, calls} = parse(args);
  const mission =
    mode === 'read'
      ? '一時設定の現在の状態を調べてください。'
      : mode === 'ensure'
        ? `一時設定を必要に応じて ${target} にしてください。`
        : `一時設定を ${target} にする操作を一度実行し、結果を確認してください。`;
  const read = {name: 'read', argumentsJson: '{}'};
  const change = {name: 'set', argumentsJson: JSON.stringify({value: target})};
  const edit = mode !== 'read';
  const runtime = new Runtime({dir: ':memory:', recover: false});
  let value = initial,
    requested = false;
  let record: OperationProof | undefined;
  try {
    const id = runtime.startLocal(
      {strategy, mission, fault: false, allowJoins: strategy !== 'single'},
      {
        mission,
        open: () =>
          localActions({
            mission,
            tools: edit ? [readTool, {name: 'set', kind: 'change', signature: 'value'}] : [readTool],
            limits: {calls: calls ?? (edit ? 3 : 1), changes: edit ? 1 : 0, turns: 2},
            plan: edit ? {reads: 0, changes: 1, required: ['set']} : {reads: 1, changes: 0, required: ['read']},
            // The mock supplies only the proposed action, never an execution result.
            select: async () => {
              const step = requested
                ? {outcome: 'ready', actions: [], inspection: []}
                : {outcome: 'next', actions: [edit ? change : read], inspection: []};
              requested = true;
              return JSON.stringify(step);
            },
            writer: edit
              ? {
                  principal: 'operator',
                  approve: action =>
                    action.name === 'set' && action.argumentsJson === change.argumentsJson
                      ? {
                          mode,
                          target: 'setting',
                          read,
                          matches: data => toggle.parse(JSON.parse(data).value) === target
                        }
                      : undefined,
                  lookup: ticket => (record?.ticket === ticket ? record : undefined)
                }
              : undefined,
            invoke: async (action, signal, ticket) => {
              signal.throwIfAborted();
              if (action.name === 'read') return {ok: true, data: JSON.stringify({value}), truncated: false};
              if (!ticket || record || action.name !== 'set' || action.argumentsJson !== change.argumentsJson)
                return {ok: false};
              // Simulate an acknowledged request racing a scheduled update. The
              // setting can match without any write by the designated operator.
              value = target;
              record = {
                ticket,
                actor: external ? 'scheduler' : 'operator',
                at: performance.now(),
                action,
                target: 'setting',
                committed: true
              };
              return {ok: true, data: 'accepted', truncated: false};
            }
          })
      }
    );
    const result = await runtime.wait(id);
    const receipt = result.localOperations?.receipt;
    if (!receipt || result.plan.resolved !== strategy || result.plan.catalog.live) throw Error();
    return {
      mock: true,
      strategy,
      mode,
      initial,
      value,
      status: result.status,
      receipt,
      explanation: explainOperations(receipt)
    };
  } finally {
    runtime.close();
  }
}

const readTool = {name: 'read', kind: 'read', signature: ''} as const;
if (import.meta.main) {
  try {
    const result = await demoLocal(process.argv.slice(2));
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== 'completed') process.exitCode = 1;
  } catch {
    console.error(
      '模擬操作を開始できません。--strategy、--mode、--initial、--target、--calls の指定を確認してください。--external は perform 専用です。'
    );
    process.exitCode = 2;
  }
}
