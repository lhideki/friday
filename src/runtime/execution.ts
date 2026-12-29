import {setTimeout as sleep} from 'node:timers/promises';
import {operationCheck} from './local-operations.ts';
import {recordFit} from '../agents/fleet-review.ts';
import {checkResearch, reportFor} from '../tools/web-search.ts';
import {fileChecks} from '../tools/verification/files.ts';
import {artifactFiles, artifactName} from '../workflows/artifact.ts';
import {simulatedFiles, simulationChecks} from '../tools/verification/simulation.ts';
import {runTool, verifyCommand, verifyTools} from '../tools/computation/execute.ts';
import type {
  AgentOutput,
  ArtifactPart,
  Artifacts,
  Check,
  EventDetail,
  Files,
  Inspection,
  Requests,
  Run,
  Task,
  WritingSpec
} from '../contracts/index.ts';
import {requestsFor} from '../models/request.ts';
import {reserveShell} from '../tools/shell/sdk.ts';
import {orderAssignments} from '../planning/assignments.ts';
import {isWriting} from '../planning/deliverables.ts';
import {canJoin} from '../shared/roles.ts';
import {finishWorker} from '../fleet/worker-team.ts';
import {ordinaryProse, textChecks} from '../tools/verification/text.ts';
import {prepareWriting} from '../workflows/writing.ts';
import {infer, rejectedTool} from './inference.ts';
import {queueSupport, reviewChecks, supportFor, supportReport, toolNote} from './participation.ts';
import {queueTool, performToolJob, grantedTool} from '../tools/maker/jobs.ts';
import {proposeTool} from '../tools/maker/retry.ts';
import type {Runtime} from './runtime.ts';

interface Job {
  t: Task;
  request: Requests;
  implementation?: Inspection;
  cap: number;
}

export async function execute(
  runtime: Runtime,
  s: Run,
  {t, request, cap, implementation}: Job,
  files: Files,
  spec: object,
  signal: AbortSignal,
  batch: number,
  checks: () => Promise<Check[]> | Check[]
): Promise<void> {
  if (!s.briefing) throw Error('フリートの監査方針がありません。');
  const meta: EventDetail = {
    task: t.id,
    agent: t.agent,
    instance: t.instance,
    model: t.model,
    system: t.system,
    effort: t.effort,
    batch
  };
  await sleep(runtime.pace, undefined, {signal});
  let decision: AgentOutput | {rejected: string} | undefined, outputs: Artifacts;
  const lookup = (toolId: string) => {
    const holder = s.plan.tasks.find(a => a.id === 'T2' && a.tool === 'cap.composeTool');
    if (!holder || (t !== holder && t.id !== 'T5')) throw Error('担当への配布記録がありません。');
    return grantedTool(runtime, s, holder, toolId);
  };
  if (t.id === 'T5') {
    const started = Date.now();
    const images: Artifacts = {};
    const capture = t.optionalFiles?.includes('preview.png')
      ? (image: Uint8Array, name = 'preview.png') => {
          if (t.optionalFiles.includes(name)) images[name] = image;
        }
      : undefined;
    const reports: Check[] = checkResearch(s.plan.tasks, files, s.plan.catalog.live, s.plan.config.mission);
    s.userChecks = reviewChecks(s.plan.tasks, files);
    const extended = s.briefing.extended;
    const policy = s.plan.features.skipReviews?.includes('UserReviewer') ? undefined : s.briefing.fuzzy;
    const measureControls =
      s.plan.config.adaptive && s.briefing.budgetPolicy.reviews.includes('UserReviewer') ? policy : undefined;
    if (t.tool === 'verify') {
      reports.push(...verifyTools(s.plan, files, runtime.inputs(s.id)));
      if (s.plan.delivery.dynamic && !s.plan.delivery.metric)
        reports.push({
          name: '別の隔離シェルで処理を再実行し、出力が一致しました',
          ok: await verifyCommand(s.plan, files, runtime.inputs(s.id), signal, lookup),
          target: 'T2'
        });
    } else if (isWriting(t.workflow)) {
      const canReview =
        s.plan.catalog.live &&
        s.briefing.budgetPolicy.reviews.includes('Reviewer') &&
        !s.plan.features.skipReviews?.includes('Reviewer');
      // These three checks only inspect the final text. A change in the
      // quoted model cost must not turn them off or enable paid extensions.
      const checkProse =
        extended ||
        (canReview &&
          s.plan.config.mode === 'fleet' &&
          s.briefing.budgetPolicy.extendedAtMultiple > 0 &&
          ordinaryProse(s.plan.delivery, s.plan.config.mission));
      reports.push(
        ...textChecks(
          files,
          s.plan.config.mission,
          runtime.inputs(s.id),
          s.plan.delivery,
          checkProse,
          policy,
          s.plan.config.adaptive && canReview
        )
      );
    } else if (t.workflow === 'artifact') {
      const result = runtime.runner
        ? await runtime.runner(files, {...s.plan.features, extended, measureControls}, signal, capture)
        : s.plan.delivery.simulation
          ? simulationChecks(s, files)
          : await fileChecks(files, s.plan.delivery, signal, {
              capture,
              policy,
              measureControls,
              mission: s.plan.config.mission
            });
      reports.push(...result);
    }
    // A fixed roster can still measure usability with the local verifier.
    if (
      (extended || s.plan.features.userReview || s.plan.config.adaptive) &&
      policy &&
      !canJoin(s.plan) &&
      s.plan.delivery?.format === 'file' &&
      s.briefing.budgetPolicy.reviews.includes('UserReviewer') &&
      reports.every(c => c.ok)
    ) {
      const trials = await checks();
      for (const c of trials) if (c.fuzzy) reports.push({...c, name: '操作確認　' + c.name, target: c.target ?? 'T2'});
    }
    signal.throwIfAborted();
    const local = operationCheck(s);
    if (local) reports.push(local);
    if (s.plan.catalog.live) runtime.observations.verify(s, reports);
    s.reports = reports;
    s.lastVerificationMs = Date.now() - started;
    outputs = {'tests.json': JSON.stringify(reports, null, 2), ...images};
  } else if (t.join?.toolRequest) {
    await performToolJob(runtime, s, t, request, signal, async () => {
      try {
        return await infer(runtime, s, t, request, signal, batch);
      } catch (error) {
        // Only malformed, fully metered outputs are optional. An unknown
        // charge or a cancellation must still stop the scheduler.
        rejectedTool(error, t.id);
        return undefined;
      }
    });
    outputs = {};
  } else if (t.tool) {
    const since = Date.now();
    if (t.quality) {
      try {
        decision = await infer(runtime, s, t, request, signal, batch);
      } catch (error) {
        if (t.id !== 'T2' || !s.plan.delivery.dynamic) throw error;
        decision = rejectedTool(error, t.id);
      }
      meta.effort = t.effort;
    }
    outputs = await runTool(
      t,
      s.plan,
      files,
      runtime.inputs(s.id),
      signal,
      decision,
      ({workerTask, ...worker}) => {
        const {trial, problem, command, stop} = worker;
        const participant = workerTask
          ? s.plan.tasks.find(item => item.id === workerTask && item.parallelFor === t.id)
          : t;
        if (!participant) throw Error('候補を作成した担当が見つかりません。');
        const detail =
          participant === t
            ? meta
            : {
                task: participant.id,
                instance: participant.instance,
                agent: participant.agent,
                system: participant.system
              };
        if (s.plan.delivery.dynamic && (trial || command || problem)) {
          runtime.observations.verify(s, [{target: participant.id, ok: !problem}]);
          Object.assign(detail, {
            model: participant.model,
            effort: participant.effort,
            batch: s.batches[participant.id]
          });
        }
        if (problem) {
          runtime.record(s, 'tool_error', '生成した処理の検証に失敗しました(' + problem + ')。', {
            ...detail,
            ...worker
          });
          if (participant.parallelFor)
            finishWorker(runtime, s, participant, '検証を通らなかったため、この候補を見送ります。');
          return;
        }
        if (command)
          return runtime.record(s, 'tool_result', command.name + ' を隔離シェルで実行しました。', {...meta, command});
        if (stop) {
          const {timing} = worker;
          const detail = timing
            ? ' 時間上限 ' +
              timing.limitSeconds +
              ' 秒のうち、残りは ' +
              (timing.remainingMs / 1000).toFixed(1) +
              ' 秒です。次の案の検証から最終評価と報告までに ' +
              (timing.requiredMs / 1000).toFixed(1) +
              ' 秒を見込みました。'
            : '';
          return runtime.record(s, 'experiment_stop', stop + detail, {...meta, ...worker});
        }
        if (!trial) {
          const {thread, start, end} = worker;
          if (thread !== undefined && start !== undefined && end !== undefined) meta.worker = {thread, start, end};
          return;
        }
        runtime.record(
          s,
          'experiment',
          trial.reason +
            ' ' +
            trial.metric +
            '　' +
            trial.before.toFixed(4) +
            ' → ' +
            trial.value.toFixed(4) +
            (trial.accepted ? '　暫定首位を更新しました。' : '　前の候補を維持します。'),
          {...detail, trial}
        );
        if (participant.parallelFor)
          finishWorker(runtime, s, participant, trial.id + ' の検証結果を集約担当に渡しました。');
      },
      progress => proposeTool(runtime, s, t, files, spec, signal, {...progress, since}),
      lookup
    );
  } else {
    if (t.role === 'UserReviewer') {
      const results = await checks();
      if (!t.checkIndices) throw Error('担当する検査項目がありません。');
      implementation = t.checkIndices.map(i => results[i] ?? {name: '操作 ' + (i + 1) + ' は未確認', ok: false});
      signal.throwIfAborted();
      // The walkthrough completes after dispatch. Preserve the original
      // shell allowance and tool grants when adding its measured results.
      const allowance = request.generation?.shellAllowance;
      request = requestsFor(t, s.plan, spec, s.feedback, [], undefined, supportFor(t, s.plan, files), implementation);
      reserveShell(t, s.plan, request, allowance);
      if (request.ceiling !== cap) throw Error('利用者評価の予約額が一致しません。');
    }
    decision = await infer(runtime, s, t, request, signal, batch);
    meta.effort = t.effort;
    if (t.id === 'T1' && decision && 'delegation' in decision && decision.delegation) {
      const {flow} = decision.delegation;
      s.proposal = {...s.proposal, flow};
      orderAssignments(s.plan, flow);
      if (s.plan.flow) runtime.record(s, 'classification', s.plan.reason, {definition: s.plan});
    }
    const fault = s.plan.config.fault && s.iteration === 1;
    const inputs =
      t.workflow && (['T1', 'T3'].includes(t.id) || (t.id === 'T4' && s.plan.delivery.convert))
        ? runtime.inputs(s.id)
        : [];
    // Support requests are handled by the Manager, never copied into
    // a file or passed along as user content.
    const content =
      t.workflow && decision && 'support' in decision && decision.support
        ? Object.fromEntries(Object.entries(decision).filter(([k]) => k !== 'support'))
        : decision;
    if (t.webSearch) outputs = reportFor(t, decision);
    else if (t.join) outputs = supportReport(t, decision && 'note' in decision ? decision : undefined, implementation);
    else if (isWriting(t.workflow))
      outputs = prepareWriting(t, s.plan, files, inputs, spec, content as WritingSpec | undefined, !!fault);
    else if (t.workflow === 'artifact' && s.plan.delivery.simulation) outputs = simulatedFiles(t, s.plan);
    else if (t.workflow === 'artifact') {
      if (!content) throw Error('成果物の応答がありません。');
      const part = content as ArtifactPart;
      outputs = artifactFiles(t, part, files);
      if (t.id === 'T1') s.plan.delivery.file = artifactName(part.extension!);
      if (t.id === 'T2')
        s.artifactFacts = {name: s.plan.delivery.file, bytes: Buffer.byteLength(outputs['artifact.txt'])};
      if (t.id === 'T3') s.criteriaFacts = {checks: part.criteria!.slice(0, 4).map(c => c.requirement.slice(0, 56))};
    } else throw Error('実行できる成果物の形式を確認できません。');
  }
  signal.throwIfAborted();
  if (
    !t.files.every(f => Object.hasOwn(outputs, f)) ||
    !Object.keys(outputs).every(f => t.files.includes(f) || t.optionalFiles?.includes(f))
  )
    throw Error('出力契約違反');
  if (!s.refinement) recordFit(runtime, s, t, request.fit);
  s.done.push(t.id);
  if (request.toolRequest) queueTool(runtime, s, t, request.toolRequest);
  else if (request.toolDecline) {
    const reason = request.toolDecline;
    runtime.record(s, 'join_declined', 'ToolMaker の参加を見送りました。' + reason, {
      ...meta,
      review: {request: {role: 'ToolMaker', from: [t.id], reason}, approved: false, granted: 0, reason}
    });
  }
  if (!s.refinement && !t.tool)
    queueSupport(s, t, decision && 'support' in decision ? decision : undefined, request.fit);
  s.inflight = s.inflight.filter(id => id !== t.id);
  s.results[t.id] = s.id + '-' + (s.seq + 1);
  if (
    (t.id === 'T2' || t.id === 'T3') &&
    (t.workflow === 'general' || t.workflow === 'document') &&
    request.shellOutcome
  ) {
    s.writingTools ??= {};
    s.writingTools[t.id] = {event_id: s.results[t.id], outcome: request.shellOutcome};
  }
  const result =
    t.id === 'T5'
      ? {reports: s.reports, userChecks: s.userChecks}
      : t.join?.toolRequest
        ? t.receipt || t.toolUnavailable
          ? {receipt: t.receipt, support: toolNote(t)}
          : {}
        : t.join
          ? {support: JSON.parse(String(outputs[t.files[0]]))}
          : t.webSearch
            ? {
                research: {
                  simulated: !s.plan.catalog.live,
                  citations: decision && 'citations' in decision ? decision.citations.length : 0
                }
              }
            : {};
  const message =
    t.id === 'T5'
      ? s.reports.filter(r => r.ok).length + ' / ' + s.reports.length + ' 試験合格'
      : t.toolUnavailable
        ? t.name + 'を見送りました。'
        : t.name + 'が完了しました。';
  runtime.record(s, 'finish', message, {...meta, ...result}, outputs);
}
