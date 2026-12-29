import {parseArtifact} from '../workflows/artifact.ts';
import {ResponseProblem} from './schema.ts';
import {readReview} from '../tools/computation/review.ts';
import {toolProgram} from '../tools/shell/sandbox.ts';
import {isRecord} from '../shared/guards.ts';
import {readVerdict} from '../tools/verification/tool.ts';
import {parseAdjustment, parseWorkflow} from '../workflows/workflow-schema.ts';

export function parseDecision(
  id: string,
  text: string,
  workflow = 'artifact',
  adjustments?: string[],
  assess?: (fit: unknown) => void,
  requestTool?: (request: unknown) => void,
  answerLead = false
) {
  const o: unknown = JSON.parse(
    text
      .trim()
      .replace(/^\x60{3}(json)?\s*/i, '')
      .replace(/\x60{3}$/, '')
  );
  if (!isRecord(o)) throw Error('応答が仕様に一致しません');
  if (workflow === 'maker') return toolProgram(o);
  if (workflow === 'tool-check') return readVerdict(o);
  if (requestTool && Object.hasOwn(o, 'toolRequest')) {
    requestTool(o.toolRequest);
    delete o.toolRequest;
  }
  if (assess && Object.hasOwn(o, 'fleet')) {
    assess(o.fleet);
    delete o.fleet;
  }
  if (workflow === 'computation' && id === 'T2' && Object.hasOwn(o, 'toolId')) {
    const {toolId, command, name, hypothesis} = o;
    if (toolId === '') delete o.toolId;
    else if (
      typeof toolId === 'string' &&
      /^[a-f0-9]{64}$/.test(toolId) &&
      command === '' &&
      typeof name === 'string' &&
      typeof hypothesis === 'string' &&
      Object.keys(o).length === 4
    )
      return {toolId};
    else throw Error('ツールの指定が不正です。');
  }
  if (workflow === 'computation') return id === 'T2' ? toolProgram(o) : readReview(id, o);
  if (workflow === 'artifact' && id === 'T2' && adjustments) return parseArtifact(id, o, true);
  if (['T2', 'T4'].includes(id) && adjustments) return parseAdjustment(o, adjustments);
  if (workflow && /^T[1-4]$/.test(id)) return parseWorkflow(workflow, id, o, answerLead);
  if (['A1', 'Q1', 'U1', 'U2', 'U3'].includes(id)) {
    if (typeof o.note !== 'string' || !o.note.trim() || o.note.length > 160)
      throw new ResponseProblem('査読の note は空にせず、日本語で120文字以内に要約してください。');
    return {note: o.note.trim()};
  }
  throw Error('応答が仕様に一致しません');
}
