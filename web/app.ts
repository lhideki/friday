import {maxSeconds} from '../src/shared/time.ts';
import {toolIntent} from '../src/shared/tool-intent.ts';
import {questionLedgerVersion} from '../src/shared/question-ledger.ts';
import type {DashboardInfo, Ledger, Plan, ReportActivity, ResumeReview, Run, RunEvent} from '../src/contracts/index.ts';
import {canJoin} from '../src/shared/roles.ts';
import {api, messageFor} from './api.ts';
import {forgetRuns} from './components/artifacts.ts';
import {MissionFiles} from './components/attachments.ts';
import {renderCatalog} from './components/catalog.ts';
import {HistoryDialog} from './components/history.ts';
import {renderIntervention} from './components/intervention.ts';
import {breakdown, renderComparison, renderQuote, showInference, type LaunchInput} from './components/plan.ts';
import {questionPanel} from './components/questions.ts';
import {downloadPdf, renderReport} from './components/report.ts';
import {renderCounters, renderResult, renderUpdates} from './components/summary.ts';
import {renderCoordination, renderForecast, renderMetrics} from './components/visuals.ts';
import {$} from './dom.ts';
import {EventStream} from './fleet/event-stream.ts';
import {inspect} from './fleet/inspector.ts';
import {activity, members, project, statusLabels, usd} from './fleet/observatory.ts';
import {Pipeline} from './fleet/pipeline.ts';
import {openTaxonomy} from './fleet/taxonomy.ts';
import type {Frame, Selection} from './fleet/types.ts';

const active = () => ['running', 'paused', 'pausing'].includes(state?.status ?? '');
const pipeline = new Pipeline(select, instruct);
const stream = new EventStream($('eventStream'), seek);
const attachments = new MissionFiles(() => invalidateEstimate('attachments'));
const strategyLabels: Record<string, string> = {};
let info: DashboardInfo,
  state: Run | null = null,
  draft: Plan | null = null,
  frame: Frame | null = null,
  events: RunEvent[] = [],
  activities: Record<number, ReportActivity> = {},
  selection: Selection = {node: 'lead'},
  run = '',
  cursor = 0,
  follow = true;
let playback: ReturnType<typeof setTimeout> | undefined,
  poll: ReturnType<typeof setTimeout> | undefined,
  estimateRequest: AbortController | null = null,
  generation = 0,
  autoBudget = true,
  planning = true,
  composing = false;
let pendingRun: {ticket: number; data: LaunchInput} | null = null,
  resumeReview: ResumeReview | null | undefined;
let draftId = crypto.randomUUID(),
  cachedEstimate: string | undefined,
  joinPreference = true;
let questionUsage: Ledger | undefined;
let controlInFlight: {id: string} | null = null;
const liveForm = () => $('engine').value !== 'mock';

function error(e: unknown) {
  const target = $('interventionDialog').open ? 'interventionNotice' : 'notice';
  $(target).textContent = messageFor(e);
}
function bind(id: string, action: () => unknown) {
  $(id).onclick = () => Promise.resolve().then(action).catch(error);
}
function config() {
  const engine = $('engine').value;
  const review = $('finalReview').value;
  const finalReview: LaunchInput['finalReview'] =
    liveForm() && (review === 'independent' || review === 'self') ? review : undefined;
  const mission = $('mission').value.trim() || (attachments.files.length ? '添付資料の要件を満たしてください。' : '');
  return {
    mission,
    strategy: $('strategy').value,
    mode: $('mode').value,
    finalReview,
    attachments: attachments.files,
    allowJoins: $('strategy').value !== 'single' && joinPreference,
    ...(autoBudget ? {} : {budget: Math.round($('budget').valueAsNumber * 1e6)}),
    ...($('iterations').value ? {iterations: Number($('iterations').value)} : {}),
    ...($('seconds').value ? {seconds: $('seconds').valueAsNumber} : {}),
    fault: $('fault').checked,
    live: liveForm(),
    draftId,
    model: engine.startsWith('id:') ? engine.slice(3) : ''
  };
}

// Keep the user's choice for other strategies when Auto selects Single.
// Reuse the same input for the estimate receipt and the subsequent launch.
function syncJoins(plan?: Plan) {
  const single = plan ? plan.resolved === 'single' : $('strategy').value === 'single';
  $('allowJoins').checked = plan ? canJoin(plan) : !single && joinPreference;
  $('allowJoins').disabled = active() || single;
  $('joinHint').hidden = !single;
}

function updateSummary() {
  const c = config();
  $('finalReview').closest('label')!.hidden = !c.live;
  const d = info.live?.discovery;
  $('start').textContent = planning ? '推定して実行' : c.live ? '実行' : 'モック実行';
  $('start').setAttribute('aria-haspopup', c.live ? 'dialog' : 'false');
  $('provider').textContent = c.live
    ? d?.error || (c.model ? '生成モデル指定 · ' + c.model : '')
    : 'モック · OpenAI を使うには、端末で task key:set を実行し、サーバーを再起動してください。';
  $('autoBudget').hidden = autoBudget || active();
}

bind('showBudget', () => {
  // Always show the original quote for this revision, even after retries.
  if (!frame) return;
  const rev = frame.current?.rev;
  breakdown(events.find(e => e.definition && e.rev === rev)?.definition ?? frame.plan);
  $('budgetDialog').showModal();
});
bind('closeBudget', () => $('budgetDialog').close());
bind('forecast', () => $('showBudget').click());
bind('autoBudget', () => {
  autoBudget = true;
  invalidateEstimate('autoBudget');
});
function renderControls() {
  if (!frame) return;
  const isActive = active();
  $('plan').disabled = isActive || Boolean(run && frame.plan.attachments?.length);
  $('showBudget').disabled = planning;
  $('start').disabled =
    planning ||
    isActive ||
    frame.plan.issues.length > 0 ||
    !$('budget').validity.valid ||
    Boolean(run && frame.plan.attachments?.length);
  $('autoBudget').hidden = autoBudget || isActive;
  $('attach').disabled = isActive;
  for (const input of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
    '.setup input,.setup textarea,.setup select'
  )) {
    input.disabled = isActive || (input.id === 'fault' && liveForm());
  }
  syncJoins(frame.plan);
  renderIntervention(isActive, state, resumeReview, controlInFlight?.id === run);
  $('play').disabled = $('follow').disabled = $('position').disabled = !run;
  $('step').disabled = cursor === events.length;
  $('play').textContent = playback ? 'Ⅱ 停止' : cursor && cursor === events.length ? '↺ 再生' : '▶ 再生';
  $('follow').classList.toggle('following', follow && !!run);
  $('position').max = String(events.length);
  $('position').value = String(cursor);
  $('cursor').textContent = cursor + ' / ' + events.length;
}

let connected = false;
function syncLiveNodes() {
  $('graph').toggleAttribute(
    'data-live',
    connected &&
      follow &&
      !playback &&
      state?.status === 'running' &&
      cursor === state.seq &&
      frame?.status === 'running'
  );
}
function syncVisibility() {
  $('graph').toggleAttribute('data-hidden', document.hidden);
}
document.addEventListener('visibilitychange', syncVisibility);
syncVisibility();

function render(fresh: ReadonlySet<number> = new Set()) {
  const seen = events.slice(0, cursor);
  const plan = seen.findLast(e => e.definition)?.definition || events[0]?.definition || draft;
  if (!plan) return;
  document.querySelector<HTMLElement>('.main')!.hidden = false;
  $('beforeEstimate').hidden = true;
  controls.removeAttribute('data-pending');
  frame = project(plan, seen);
  const {current, status, nodes} = frame;
  $('runningMark').hidden = !(playback || (follow && ['running', 'pausing'].includes(status)));
  if (!nodes[selection.node])
    selection = {node: nodes.lead ? 'lead' : nodes.research1 ? 'research1' : Object.keys(nodes)[0]};
  if ((selection.event?.seq ?? 0) > cursor || selection.event?.rev !== current?.rev) selection.event = null;
  if (!frame.pipes.some(p => p.id === selection.pipe)) selection.pipe = null;
  renderCounters(frame, follow, cursor === events.length, questionUsage);
  showInference(plan, info, strategyLabels, run);
  renderReport(frame.report, seek, frame.report ? activities[frame.report.seq] : undefined);
  $('askFleet').hidden = !frame.report;
  questionsPanel.update();
  renderForecast($('forecast'), run || planning ? null : plan);
  renderMetrics($('metrics'), frame, seen, frame.report ? () => $('reportDialog').showModal() : undefined, showNode);
  $('metricsLink').hidden = $('metrics').hidden;
  renderCoordination($('coordination'), frame.trace, seek);
  $('coordinationLink').hidden = $('coordination').hidden;
  renderUpdates(frame, showNode);
  if (run) {
    if (document.activeElement !== $('mission')) $('mission').value = plan.config.mission;
    attachments.showHistory(plan.attachments ?? []);
  }
  renderControls();
  const available = new Set(
    active() && state
      ? members(state.plan)
          .filter(i => i.addressable)
          .flatMap(i => [i.id, ...(i.roles ?? [i.role]).map(role => 'role:' + role)])
      : []
  );
  pipeline.render(frame, selection, fresh, available);
  syncLiveNodes();
  inspect(frame, selection, info.taxonomy, seek, select, available, instruct, questionsPanel.open);
  renderResult(seen, run, frame);
  if (run) stream.render(frame, seen, selection, follow, events.length);
}

function select(node: string, pipe?: string) {
  selection = {node, pipe, pinned: true};
  render();
  if (matchMedia('(max-width: 900px)').matches) document.querySelector('.inspect')?.scrollIntoView({block: 'nearest'});
}
function showNode(id: string) {
  select(id);
  if (!matchMedia('(max-width: 900px)').matches) {
    const card = pipeline.element(id);
    card.querySelector<HTMLButtonElement>('.node-select')?.focus({preventScroll: true});
    card.scrollIntoView({block: 'center', inline: 'nearest'});
  }
}
bind('reportSummary', () => $('reportDialog').showModal());
const questionsPanel = questionPanel(
  seek,
  () => frame?.report && {...frame.report, follow},
  () => renderReport(frame?.report, seek, frame?.report ? activities[frame.report.seq] : undefined),
  (id, account) => {
    if (run !== id) return;
    questionUsage = account;
    // Question charges do not append mission events. A pending search quote
    // still has to reflect them even when the polling cursor has not moved.
    if (resumeReview && state?.status === 'paused') {
      const remaining = state.plan.config.budget - state.cost - state.reserved - account.spent;
      if (remaining !== resumeReview.remaining) $('allowExtra').checked = false;
      resumeReview = {...resumeReview, remaining};
    }
    if (follow && state) render();
  },
  halt
);
bind('askFleet', () => questionsPanel.open());
bind('closeReport', () => $('reportDialog').close());
$('savePdf').onclick = downloadPdf;
bind('observerSummary', () => select('observer'));
bind('fundingSummary', () => showNode('observer'));
function halt() {
  clearTimeout(playback);
  playback = undefined;
  $('runningMark').hidden = true;
  $('packetGroup').replaceChildren();
}
function seek(n: number, pipe?: string) {
  halt();
  cursor = n;
  follow = false;
  const e = events[n - 1];
  if (pipe) selection = {node: frame?.pipes.find(p => p.id === pipe)?.from ?? selection.node, pipe};
  else if (e) selection = {node: activity(e).id, event: e};
  else selection = {node: 'lead'};
  render();
}

async function historyList() {
  const options = await api.history();
  $('deleteRun').disabled = !options.length;
  $('history').replaceChildren(
    new Option('新しい実行', ''),
    ...options.map(o => new Option(statusLabels[o.status] + ' · ' + o.id.slice(0, 6) + ' · ' + o.mission, o.id))
  );
  $('history').value = run;
}
function reset(id: string) {
  halt();
  if (id) {
    draftId = crypto.randomUUID();
    cachedEstimate = undefined;
  }
  clearTimeout(poll);
  cancelEstimate();
  generation++;
  controlInFlight = null;
  planning = false;
  sessionStorage.setItem('selectedRun', id);
  const url = new URL(location.href);
  if (url.searchParams.has('run') && url.searchParams.get('run') !== id) {
    url.searchParams.delete('run');
    history.replaceState(null, '', url);
  }
  run = id;
  events = [];
  activities = {};
  state = null;
  connected = false;
  syncLiveNodes();
  draft = null;
  cursor = 0;
  follow = true;
  selection = {node: 'lead'};
  questionUsage = undefined;
  resumeReview = null;
  $('allowExtra').checked = false;
  $('historyNotice').textContent = '';
  $('missionHint').textContent = '';
  $('comparison').hidden = true;
  $('comparison').open = false;
  controls.setAttribute('aria-busy', 'false');
  $('message').value = '';
  $('target').value = 'fleet';
  stream.clear();
}
function pollEvents(settling = false, ms = state?.status === 'paused' ? 1000 : 220) {
  clearTimeout(poll);
  if (!active() && !settling) return;
  const token = generation;
  poll = setTimeout(
    () =>
      refresh(true).catch(e => {
        if (token !== generation) return;
        connected = false;
        syncLiveNodes();
        if (e.status === 404 || (!active() && !settling)) return error(e);
        stream.disconnected();
        pollEvents(settling, 1000);
      }),
    ms
  );
}
async function refresh(changesOnly = false) {
  clearTimeout(poll);
  const token = generation,
    requestedAccount = questionLedgerVersion(questionUsage);
  const result = await api.read(run, events.length, changesOnly, questionUsage, stream.traceCursor);
  if (token !== generation) return;
  const reconnected = !connected;
  connected = true;
  stream.receiveTraces(result.trace ?? []);
  if (result.unchanged) {
    if (reconnected) syncLiveNodes();
    if (stream.offline && frame) stream.render(frame, events.slice(0, cursor), selection, follow, events.length);
    else stream.renderTraces(follow, cursor);
    pollEvents(result.settling);
    return;
  }
  if (result.state.seq < events.length) return;
  const receivedAccount = questionLedgerVersion(result.questionUsage),
    currentAccount = questionLedgerVersion(questionUsage);
  // A delayed poll must not undo a question response already shown here.
  if (requestedAccount !== currentAccount && receivedAccount === requestedAccount) {
    pollEvents(result.settling, 0);
    return;
  }
  const accountChanged = currentAccount !== receivedAccount;
  const before = events.length,
    wasPaused = state?.status === 'paused';
  state = result.state;
  questionUsage = result.questionUsage;
  if (
    resumeReview?.seq !== result.resumeReview?.seq ||
    resumeReview?.remaining !== result.resumeReview?.remaining ||
    resumeReview?.reserve !== result.resumeReview?.reserve ||
    resumeReview?.estimate !== result.resumeReview?.estimate
  )
    $('allowExtra').checked = false;
  resumeReview = result.resumeReview;
  Object.assign(activities, result.activities);
  for (const e of result.events) if (e.seq === events.length + 1) events.push(e);
  if (follow) cursor = events.length;
  if (before !== events.length || stream.offline || reconnected) {
    const fresh =
      follow && state.status === 'running' ? new Set(events.slice(before).map(e => e.seq)) : new Set<number>();
    if (follow && before && state.status === 'completed') {
      for (const e of events.slice(before)) fresh.add(e.seq);
    }
    render(fresh);
  } else if (accountChanged && frame) {
    // Keep event rows, animation and the replay cursor intact.
    renderCounters(frame, follow, cursor === events.length, questionUsage);
    renderControls();
  }
  stream.renderTraces(follow, cursor);
  pollEvents(result.settling);
  if (!wasPaused && follow && resumeReview?.manager && !document.querySelector('dialog[open]')) {
    await intervene('fleet');
    $('declineResearch').focus();
  }
  if (wasPaused || !active() || state.status === 'paused') await historyList();
}
async function load(id: string): Promise<void> {
  reset(id);
  attachments.clear();
  $('start').disabled = $('showBudget').disabled = true;
  if (!id) {
    draftId = crypto.randomUUID();
    cachedEstimate = undefined;
    joinPreference = true;
    $('finalReview').value = '';
    autoBudget = true;
    $('engine').value = info.live ? 'live' : 'mock';
    $('strategy').value = 'auto';
    $('mode').value = 'fleet';
    $('iterations').value = '';
    $('seconds').value = '';
    engineChanged();
    return invalidateEstimate();
  }
  const ticket = generation;
  try {
    await refresh();
  } catch (e) {
    if (ticket !== generation) return;
    if (!(e instanceof Error && 'status' in e && e.status === 404)) throw e;
    await historyList();
    return load('');
  }
  if (state && run === id) {
    const c = state.plan.config;
    joinPreference = c.allowJoins !== false;
    $('finalReview').value = c.finalReview ?? '';
    const engine = info.live ? (c.model ? 'id:' + c.model : 'live') : 'mock';
    $('engine').value = engine;
    if (!$('engine').value) $('engine').value = info.live ? 'live' : 'mock';
    for (const key of ['strategy', 'mode'] as const) $(key).value = c[key];
    $('seconds').value = c.autoSeconds ? '' : String(c.seconds);
    $('iterations').value = c.autoIterations ? '' : String(c.iterations ?? '');
    if (c.mode === 'single') {
      $('strategy').value = 'single';
      $('mode').value = 'uniform';
    }
    $('fault').checked = !liveForm() && c.fault;
    autoBudget = c.budgetMode === 'auto';
    $('budget').value = String(c.budget / 1e6);
    updateSummary();
    render();
  }
}
function resetTelemetryScope() {
  $('telemetryScope').textContent = 'ESTIMATE · 推定前';
  $('telemetryScope').dataset.view = 'estimate';
  $('telemetryLatest').hidden = true;
}
function clearPlan() {
  frame = draft = null;
  document.querySelector<HTMLElement>('.main')!.hidden = true;
  $('beforeEstimate').hidden = false;
  $('comparison').hidden = true;
  $('comparison').open = false;
  $('comparisonRows').replaceChildren();
  renderForecast($('forecast'), null);
  $('metrics').hidden = true;
  $('metricsLink').hidden = true;
  $('coordinationLink').hidden = true;
  $('coordination').hidden = true;
  $('coordination').open = false;
  $('metrics').replaceChildren();
  renderReport(null, seek);
  $('runningMark').hidden = true;
  pipeline.clear();
  stream.clear();
  for (const id of ['details', 'result', 'reason', 'runId', 'breakdown']) $(id).replaceChildren();
  for (const id of ['inputTokens', 'outputTokens', 'totalTokens']) $(id).textContent = '0';
  resetTelemetryScope();
  $('balance').textContent = $('policyStatus').textContent = '—';
  $('time').textContent = '0.00 s';
  $('cost').textContent = usd(0);
  $('iteration').textContent = 'LOOP 01';
  $('instances').hidden = true;
  $('observerSummary').hidden = true;
  $('fundingSummary').hidden = true;
  $('joinSummary').hidden = true;
  $('effortSummary').hidden = true;
  $('completed').textContent = '0/0';
  $('eventCount').textContent = '0 events';
  $('cursor').textContent = '0 / 0';
  $('position').value = '0';
  $('status').className = 'pill';
  $('status').textContent = '入力待ち';
  $('download').hidden = true;
  for (const id of ['position', 'play', 'step', 'follow'] as const) $(id).disabled = true;
}

function cancelEstimate() {
  estimateRequest?.abort();
  estimateRequest = null;
  $('plan').textContent = '推定';
}

// Only the explicit estimate action can turn edited input into a runnable plan.
function invalidateEstimate(field?: string) {
  if (active()) return;
  if (field === 'budget' || field === 'autoBudget') cachedEstimate = draft?.estimateId ?? cachedEstimate;
  else if (field !== 'retry') cachedEstimate = undefined;
  halt();
  cancelEstimate();
  generation++;
  if (run) {
    reset('');
    $('history').value = '';
    attachments.showHistory([]);
    if (field === 'mission' || field === 'attachments') {
      $('finalReview').value = '';
      $('strategy').value = 'auto';
      $('mode').value = 'fleet';
      autoBudget = true;
    }
  }
  if (field === 'budget') autoBudget = !$('budget').value && !$('budget').validity.badInput;
  planning = true;
  if (frame || draft || !field) clearPlan();
  resetTelemetryScope();
  $('notice').textContent = $('historyNotice').textContent = '';
  $('autoStrategy').textContent = 'Auto(自動選択)';
  $('strategyName').textContent = '';
  $('strategyName').title = '';
  $('budgetHint').textContent = autoBudget ? '上限を指定できます' : '手動上限を維持します';
  if (autoBudget) $('budget').value = '';
  $('iterations').placeholder = '自動';
  $('seconds').placeholder = '自動';
  updateSummary();
  const empty = !config().mission;
  const waiting = composing || attachments.busy;
  controls.toggleAttribute('data-pending', true);
  controls.setAttribute('aria-busy', String(attachments.busy));
  $('plan').disabled = empty || waiting;
  $('start').disabled =
    empty || waiting || !$('seconds').validity.valid || (!autoBudget && !$('budget').validity.valid);
  $('showBudget').disabled = true;
  $('modeBadge').textContent = liveForm() ? '実モデル · 推定前' : 'モック · 推定前';
  $('modeBadge').classList.remove('live');
  $('costLabel').textContent = liveForm() ? '推計推論費' : '模擬コスト';
  $('scope').textContent = liveForm()
    ? '推定ボタンで Manager が編成を比較します。モデルの推定費も予算に含めます。'
    : '推定は端末内で行います。外部モデルへの送信や課金はありません。';
  $('estimateStep').textContent = '推定の流れ';
  $('missionHint').textContent = waiting
    ? composing
      ? '変換の確定を待っています。'
      : '添付を読み込んでいます。'
    : empty
      ? '命題を入力するか、資料を添付してください。'
      : '編成案を確認するには「推定」、そのまま進むには「推定して実行」を選びます。';
  if (!field) {
    $('attach').disabled = false;
    for (const input of controls.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
      'input,textarea,select'
    ))
      input.disabled = input.id === 'fault' && liveForm();
    $('intervene').disabled = true;
  }
  syncJoins();
}

async function estimate() {
  if (active() || estimateRequest || $('plan').disabled || composing || attachments.busy) return;
  const options = config();
  if (!options.mission) return;
  $('seconds').max = String(maxSeconds);
  if (!$('seconds').validity.valid)
    throw Error('時間上限は1〜' + maxSeconds + '秒の整数で入力するか、空欄にしてください。');
  if (!autoBudget && !$('budget').validity.valid)
    throw Error('予算を 0 ～ 10 USD の範囲で小数点以下6桁まで入力してください。');
  if (run) reset('');
  const ticket = ++generation;
  planning = true;
  estimateRequest = new AbortController();
  controls.setAttribute('aria-busy', 'true');
  controls.toggleAttribute('data-pending', true);
  $('start').disabled = $('showBudget').disabled = $('plan').disabled = true;
  $('plan').textContent = '推定中…';
  $('notice').textContent = '';
  $('history').value = '';
  clearPlan();
  $('telemetryScope').textContent = 'ESTIMATE · 推定中';
  $('estimateStep').textContent = '編成と予算を推定しています';
  $('missionHint').textContent = '各編成で役割とモデルを割り当て、並列処理と改善に必要な費用を検算しています。';
  let p;
  try {
    const query = {
      ...options,
      compare: true,
      requestId: crypto.randomUUID(),
      ...(cachedEstimate ? {estimateId: cachedEstimate} : {})
    };
    // Keep a paid estimate attached to the draft that requested it. A
    // purely local comparison remains interruptible as the user edits.
    const lock = options.live && !cachedEstimate && options.budget !== 0;
    const disabled = $('deleteRun').disabled;
    if (lock) {
      controls.inert = $('history').disabled = $('deleteRun').disabled = $('catalogButton').disabled = true;
      $('missionHint').textContent = 'Manager が命題と編成案を比較し、修正に必要な予算を検討しています。';
    }
    try {
      p = await api.plan(query, estimateRequest.signal);
    } finally {
      if (lock) {
        controls.inert = $('history').disabled = $('catalogButton').disabled = false;
        $('deleteRun').disabled = disabled;
      }
    }
  } catch (e) {
    if (ticket !== generation) return;
    invalidateEstimate('retry');
    $('missionHint').textContent = '推定できませんでした。入力内容を確認してから、もう一度推定してください。';
    throw e;
  }
  if (ticket !== generation) return;
  reset('');
  cachedEstimate = undefined;
  attachments.showHistory([]);
  draft = p;
  if (autoBudget) $('budget').value = p.budgetEstimate || p.budgetProjection ? String(p.config.budget / 1e6) : '';
  updateSummary();
  renderComparison(p, strategyLabels);
  render();
  return true;
}

bind('start', async () => {
  if (active() || $('runDialog').open || $('start').disabled || estimateRequest) return;
  if (planning) {
    // Explicit single action, never re-estimate merely because controls changed.
    if (!(await estimate())) return;
    if (planning || active() || !draft || $('start').disabled) return;
  }
  // Submit exactly the amount currently shown, even if the model list or
  // recent success rates change between planning and launch.
  const data: LaunchInput = {
    ...config(),
    estimateId: draft?.estimateId,
    budget: Math.round($('budget').valueAsNumber * 1e6),
    budgetMode: autoBudget ? 'auto' : 'manual'
  };
  if (!data.live) return launch(data, false);
  // Re-evaluate a replayed plan with today's routing data and the displayed cap.
  const ticket = generation;
  $('start').disabled = true;
  let quote;
  try {
    quote = await api.plan(data);
  } catch (e) {
    if (ticket !== generation) return;
    throw e;
  } finally {
    if (ticket === generation) $('start').disabled = false;
  }
  if (ticket !== generation) return;
  if (quote.issues.length || !quote.budgetEstimate) throw Error(quote.issues.join(' / ') || '費用を見積もれません');
  if (quote.local) return launch(data, false);
  data.decisions = renderQuote(quote, data, strategyLabels);
  if (data.finalReview) data.reviewConsent = quote.reviewConsent;
  pendingRun = {ticket, data};
  $('runDialog').showModal();
});
bind('cancelRun', () => $('runDialog').close());
$('runDialog').onclose = () => {
  pendingRun = null;
};
bind('confirmRun', () => {
  if (!$('runDialog').open || !pendingRun) return;
  const {ticket, data} = pendingRun;
  pendingRun = null;
  $('runDialog').close();
  if (ticket !== generation || planning || active())
    throw Error('実行条件が変わりました。もう一度費用を確認してください。');
  return launch(data, true);
});
async function launch(data: LaunchInput, confirm: boolean) {
  cancelEstimate();
  halt();
  planning = true;
  generation++;
  $('start').disabled = $('history').disabled = $('deleteRun').disabled = true;
  controls.inert = true;
  try {
    const {id} = await api.start({...data, confirm});
    reset(id);
    attachments.clear();
    await historyList();
    await refresh();
  } catch (e) {
    planning = false;
    render();
    throw e;
  } finally {
    controls.inert = $('history').disabled = false;
  }
}
bind('plan', estimate);
async function control(action: string) {
  if (!state || controlInFlight?.id === run) return;
  const field = $('message'),
    message = field.value,
    target = $('target').value;
  if (action === 'steer' && !message.trim()) {
    field.setCustomValidity('追加指示を入力してください。');
    field.reportValidity();
    return;
  }
  if (action === 'steer' && !target) throw Error('指示先を選択してください。');
  const approval =
    action === 'declineResearch'
      ? {seq: state.seq}
      : action === 'resume' && $('allowExtra').checked
        ? (resumeReview ?? undefined)
        : undefined;
  const request = {id: run},
    ticket = generation;
  controlInFlight = request;
  $('interventionNotice').textContent = '';
  renderControls();
  try {
    await api.control(request.id, {action, message, target, approval});
    if (ticket !== generation) return;
    if (action === 'steer') {
      const intent = toolIntent(message);
      // The user may already have entered another instruction while waiting.
      if (field.value === message && $('target').value === target) field.value = '';
      $('interventionNotice').textContent =
        intent === 'request'
          ? '再開後に Manager がツールの依頼内容を確認します。参加の可否と理由は Fleet Pipeline に表示されます。'
          : intent === 'consider'
            ? '再開後に ToolMaker の参加を検討します。結果は Fleet Pipeline に表示されます。'
            : '指示を記録しました。再開すると反映されます。';
    }
    if (action === 'undo') $('interventionNotice').textContent = '直前の指示を取り消しました。';
    if (['cancel', 'resume', 'declineResearch'].includes(action)) $('interventionDialog').close();
    halt();
    follow = true;
    await refresh();
  } catch (e) {
    if (ticket === generation) throw e;
  } finally {
    if (controlInFlight === request) {
      controlInFlight = null;
      if (ticket === generation) renderControls();
    }
  }
}
function instruct(node: string, target: string) {
  selection = {node, pinned: true};
  intervene(target).catch(error);
}
async function intervene(target?: string) {
  if (!state || !frame || !active() || $('interventionDialog').open) return;
  halt();
  follow = true;
  cursor = events.length;
  const task = frame.nodes[selection.node]?.task;
  render();
  $('target').value =
    target ?? (task?.quality || (task?.tool && task.role !== 'Verifier') ? (task.instance ?? task.agent) : 'fleet');
  if (!$('target').value) throw Error('編成が変わりました。現在の個体を選択してください。');
  $('interventionNotice').textContent = '';
  $('interventionDialog').showModal();
  $('message').focus();
  if (state.status === 'running') await control('pause');
}
bind('pause', intervene);
bind('intervene', intervene);
$('message').oninput = () => $('message').setCustomValidity('');
$('allowExtra').onchange = renderControls;
for (const action of ['resume', 'cancel', 'steer', 'undo', 'declineResearch']) bind(action, () => control(action));
bind('dismissIntervention', () => $('interventionDialog').close());
$('engine').onchange = engineChanged;
function engineChanged() {
  $('fault').closest('label')!.hidden = liveForm();
  $('fault').disabled = liveForm();
  $('fault').checked = !liveForm();
  updateSummary();
}
$('history').onchange = () => load($('history').value).catch(error);
const historyDialog = new HistoryDialog(strategyLabels, async ids => {
  try {
    forgetRuns(ids);
    if (ids.includes(run)) {
      $('mission').value = info.sample;
      $('history').value = '';
      clearPlan();
      await load('');
    }
    await historyList();
    $('historyNotice').textContent = '実行履歴 ' + ids.length + ' 件を削除しました。';
    $('history').focus();
  } catch (e) {
    error(e);
  }
});
bind('deleteRun', () => {
  halt();
  return historyDialog.open(run);
});
$('position').oninput = () => seek(Number($('position').value));
bind('reset', () => (run ? seek(0) : load('')));
bind('step', () => seek(Math.min(cursor + 1, events.length)));
function showLatest() {
  halt();
  cursor = events.length;
  selection = {node: selection.node};
  follow = true;
  $('log').scrollTop = 0;
  render();
}
bind('follow', showLatest);
bind('streamLatest', showLatest);
bind('telemetryLatest', () => {
  showLatest();
  $('telemetryScope').focus({preventScroll: true});
});
function schedule() {
  playback = setTimeout(
    () => {
      const first = events[cursor++];
      if (first.type === 'start' && first.batch) {
        while (events[cursor]?.type === 'start' && events[cursor].batch === first.batch) cursor++;
      }
      const fresh = new Set(events.slice(first.seq - 1, cursor).map(e => e.seq));
      if (cursor === events.length) halt();
      render(fresh);
      if (playback) schedule();
    },
    850 / Number($('speed').value)
  );
}
bind('play', () => {
  if (playback) halt();
  else {
    follow = false;
    if (cursor === events.length) cursor = 0;
    selection.event = null;
    schedule();
  }
  render();
});
$('speed').onchange = () => {
  if (playback) {
    halt();
    schedule();
  }
};
const controls = document.querySelector<HTMLElement>('.setup')!;
$('mission').addEventListener('compositionstart', () => {
  composing = true;
  invalidateEstimate('mission');
});
$('mission').addEventListener('compositionend', () => {
  composing = false;
  invalidateEstimate('mission');
});
controls.addEventListener('input', e => {
  if (!(e.target instanceof HTMLElement)) return;
  if (e.target instanceof HTMLInputElement && e.target.id === 'allowJoins') joinPreference = e.target.checked;
  if (e.target.id !== 'files') invalidateEstimate(e.target.id);
});
bind('catalogButton', async () => {
  await catalog();
  $('catalog').showModal();
});
bind('taxonomyButton', () => openTaxonomy(info.taxonomy, frame?.plan));
bind('closeCatalog', () => $('catalog').close());
bind('refreshCatalog', async () => {
  $('refreshCatalog').disabled = true;
  try {
    await api.refreshModels();
    await catalog();
    if (!run) invalidateEstimate('catalog');
  } finally {
    $('refreshCatalog').disabled = false;
  }
});
try {
  info = await catalog();
  $('mission').value = info.sample;
  $('engine').value = info.live ? 'live' : 'mock';
  engineChanged();
  await historyList();
  const activeRun = [...$('history').options].find(o => /^(実行中|停止待ち|一時停止) /.test(o.text));
  const stored = new URLSearchParams(location.search).get('run') || sessionStorage.getItem('selectedRun');
  const previous = [...$('history').options].find(o => o.value === stored);
  await load(activeRun?.value || previous?.value || '');
} catch (e) {
  error(e);
} finally {
  controls.inert = false;
}
async function catalog() {
  info = await api.info();
  renderCatalog(info, strategyLabels);
  attachments.configure(info.attachmentLimits);
  updateSummary();
  return info;
}
