import type {DatabaseSync, SQLOutputValue} from 'node:sqlite';
import type {Program, ToolReceipt, ToolRequest, ToolVerdict} from '../../contracts/index.ts';
import {readJson, transaction} from '../../persistence/sqlite.ts';
import {checksum} from '../digest.ts';
import {toolProgram} from '../shell/sandbox.ts';
import {regressionCases, verifyTool, type Examples} from '../verification/tool.ts';
import {contractKey} from './contract.ts';

// Source belongs to a version, never to the plan, event log or answer files.
// A run may use only versions explicitly issued to its own revision.
export function initToolLibrary(db: DatabaseSync) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS tool_drafts (' +
      'run TEXT NOT NULL,rev INTEGER NOT NULL, iteration INTEGER NOT NULL, task TEXT NOT NULL, contract TEXT NOT NULL,' +
      'command TEXT NOT NULL, hash TEXT NOT NULL, cached TEXT, PRIMARY KEY(run,rev,iteration,task));' +
      'CREATE TABLE IF NOT EXISTS tool_versions (' +
      'id TEXT PRIMARY KEY, name TEXT NOT NULL, version INTEGER NOT NULL, contract TEXT NOT NULL,' +
      'parent TEXT, source TEXT NOT NULL, examples TEXT NOT NULL, passed INTEGER NOT NULL, UNIQUE(name, version));' +
      'CREATE INDEX IF NOT EXISTS tools_by_contract ON tool_versions(contract, passed);' +
      'CREATE TABLE IF NOT EXISTS tool_history (' +
      'run TEXT NOT NULL, rev INTEGER NOT NULL, iteration INTEGER NOT NULL, task TEXT NOT NULL,' +
      'actor TEXT NOT NULL, action TEXT NOT NULL, version_id TEXT NOT NULL, feedback TEXT);' +
      'CREATE INDEX IF NOT EXISTS issued_tools ON tool_history(run,rev,version_id);' +
      'CREATE INDEX IF NOT EXISTS tool_references ON tool_history(version_id)'
  );
}

// Called inside the same transaction as deletion of mission history.
export function removeToolHistory(db: DatabaseSync, run: string) {
  db.prepare('DELETE FROM tool_drafts WHERE run=?').run(run);
  db.prepare('DELETE FROM tool_history WHERE run=?').run(run);
  db.exec('DELETE FROM tool_versions WHERE NOT EXISTS (SELECT 1 FROM tool_history WHERE version_id=tool_versions.id)');
}

export interface ToolContext {
  run: string;
  rev: number;
  iteration: number;
  task: string;
  actor: string;
}

function record(db: DatabaseSync, ctx: ToolContext, id: string, action: string, feedback?: string) {
  db.prepare(
    'INSERT INTO tool_history(run,rev,iteration,task,actor,action,version_id,feedback) VALUES(?,?,?,?,?,?,?,?)'
  ).run(ctx.run, ctx.rev, ctx.iteration, ctx.task, ctx.actor, action, id, feedback ?? null);
}

function identity(name: string, contract: string, source: string, examples: string) {
  return checksum(JSON.stringify([name, contract, source, examples]));
}

function decode(row: Record<string, SQLOutputValue> | undefined) {
  if (!row || row.passed !== 1) return;
  const {source, id, contract, examples} = row;
  if (
    typeof row.name !== 'string' ||
    typeof source !== 'string' ||
    typeof contract !== 'string' ||
    typeof examples !== 'string' ||
    identity(row.name, contract, source, examples) !== id
  )
    throw Error('ツールの保存内容が一致しません。');
  const program = toolProgram({name: row.name, command: source, hypothesis: '検査済みの処理です。'});
  const cases = readJson<Examples>(examples);
  return {
    program,
    examples: cases,
    receipt: {
      name: program.name,
      id,
      version: Number(row.version),
      passed: true,
      checks: cases.length,
      reused: true
    } satisfies ToolReceipt
  };
}

export function lookupTool(db: DatabaseSync, request: ToolRequest) {
  return decode(
    db
      .prepare('SELECT * FROM tool_versions WHERE contract=? AND passed=1 ORDER BY version DESC LIMIT 1')
      .get(contractKey(request))
  );
}

export function issuedTool(db: DatabaseSync, ctx: ToolContext, id: string) {
  const stored = decode(
    db
      .prepare(
        "SELECT v.* FROM tool_versions v JOIN tool_history h ON h.version_id=v.id WHERE v.id=? AND h.run=? AND h.rev=? AND h.action IN ('created','reused') AND v.passed=1 LIMIT 1"
      )
      .get(id, ctx.run, ctx.rev)
  );
  if (!stored) throw Error('配布を確認できないツールです。');
  return stored;
}

export function recordUse(db: DatabaseSync, ctx: ToolContext, id: string) {
  issuedTool(db, ctx, id);
  record(db, ctx, id, 'used');
}

function archiveTool(
  db: DatabaseSync,
  ctx: ToolContext,
  request: ToolRequest,
  program: Program,
  examples: Examples,
  passed: boolean,
  from: string[],
  review?: string
) {
  const contract = contractKey(request);
  const cases = JSON.stringify(examples);
  const id = identity(request.name, contract, program.command, cases);
  return transaction(db, () => {
    const prior = db.prepare('SELECT version,passed FROM tool_versions WHERE id=?').get(id);
    const version = Number(
      prior?.version ??
        db.prepare('SELECT COALESCE(MAX(version),0)+1 AS next FROM tool_versions WHERE name=?').get(request.name)!.next
    );
    if (!prior)
      db.prepare(
        'INSERT INTO tool_versions(id,name,version,contract,parent,source,examples,passed) VALUES(?,?,?,?,?,?,?,?)'
      ).run(id, request.name, version, contract, request.previous ?? null, program.command, cases, Number(passed));
    const ok = passed && (!prior || prior.passed === 1);
    for (const actor of from)
      record(db, {...ctx, actor}, id, request.previous ? 'improvement' : 'request', request.feedback);
    record(db, ctx, id, ok ? 'passed' : 'failed', review);
    record(db, {...ctx, actor: 'tool-maker'}, id, !ok ? 'rejected' : prior ? 'reused' : 'created');
    db.prepare('DELETE FROM tool_drafts WHERE run=? AND rev=? AND iteration=? AND task=?').run(
      ctx.run,
      ctx.rev,
      ctx.iteration,
      ctx.task
    );
    return {
      name: request.name,
      id,
      version,
      passed: ok,
      checks: examples.length,
      reused: ok && !!prior
    } satisfies ToolReceipt;
  });
}

export function stageTool(
  db: DatabaseSync,
  ctx: ToolContext,
  request: ToolRequest,
  candidate: Program,
  cached?: string
) {
  if (checksum(candidate.command) !== candidate.hash) throw Error('ツールのソースを検査できません。');
  if (Buffer.byteLength(JSON.stringify({source: candidate.command})) > 16000) return false;
  db.prepare('INSERT OR REPLACE INTO tool_drafts VALUES(?,?,?,?,?,?,?,?)').run(
    ctx.run,
    ctx.rev,
    ctx.iteration,
    ctx.task,
    contractKey(request),
    candidate.command,
    candidate.hash,
    cached ?? null
  );
  return true;
}

export function draftFor(db: DatabaseSync, ctx: ToolContext, request: ToolRequest) {
  const row = db
    .prepare('SELECT * FROM tool_drafts WHERE run=? AND rev=? AND iteration=? AND task=?')
    .get(ctx.run, ctx.rev, ctx.iteration, ctx.task);
  if (
    !row ||
    row.contract !== contractKey(request) ||
    typeof row.command !== 'string' ||
    row.hash !== checksum(row.command)
  )
    throw Error('検査対象のツールを確認できません。');
  const program = toolProgram({name: request.name, command: row.command, hypothesis: '検査待ちです。'});
  return {program, cached: typeof row.cached === 'string' ? row.cached : undefined};
}

// Replaying an exact contract can reuse the previously reviewed version.
// Even a cache hit must pass this revision's local checks before distribution.
export async function inspectTool(
  db: DatabaseSync,
  ctx: ToolContext,
  request: ToolRequest,
  from: string[],
  verdict: ToolVerdict | undefined,
  signal: AbortSignal
) {
  const {program, cached} = draftFor(db, ctx, request);
  const parent = request.previous ? issuedTool(db, ctx, request.previous) : undefined;
  if (parent && parent.receipt.name !== request.name) throw Error('改善するツール名が一致しません。');
  let checks: Examples | undefined;
  if (cached) {
    const approved = lookupTool(db, request);
    if (approved?.receipt.id === cached && approved.program.hash === program.hash) checks = approved.examples;
  } else if (verdict) {
    checks = regressionCases(parent?.examples ?? [], request.examples, verdict);
  }
  const passed = !!checks && (await verifyTool(program, checks, signal));
  signal.throwIfAborted();
  return archiveTool(db, ctx, request, program, checks ?? request.examples, passed, from, verdict?.note);
}
