// Controls in index.html have stable element types. Text-only containers
// use the HTMLElement fallback. Dynamic nodes are created by make() below.
export const controlIds = {
  img: ['runningMark'],
  select: [
    'history',
    'strategy',
    'engine',
    'finalReview',
    'mode',
    'speed',
    'questionTarget',
    'historyStatus',
    'historyMode',
    'target',
    'taxonomyAxis'
  ],
  button: [
    'deleteRun',
    'attach',
    'plan',
    'start',
    'intervene',
    'reset',
    'autoBudget',
    'showBudget',
    'taxonomyButton',
    'catalogButton',
    'forecast',
    'streamLatest',
    'telemetryLatest',
    'askFleet',
    'pause',
    'reportSummary',
    'fundingSummary',
    'observerSummary',
    'play',
    'step',
    'follow',
    'askReporter',
    'closeReport',
    'sendQuestion',
    'cancelRun',
    'confirmRun',
    'selectAllRuns',
    'clearRuns',
    'dismissDelete',
    'backToSelection',
    'reviewDelete',
    'confirmDelete',
    'closeBudget',
    'undo',
    'declineResearch',
    'cancel',
    'dismissIntervention',
    'steer',
    'resume',
    'closeTaxonomy',
    'closeCatalog',
    'refreshCatalog'
  ],
  textarea: ['mission', 'questionText', 'message'],
  input: [
    'files',
    'budget',
    'allowJoins',
    'iterations',
    'seconds',
    'fault',
    'position',
    'historySearch',
    'historyAll',
    'allowExtra',
    'taxonomySearch'
  ],
  option: ['autoStrategy'],
  details: ['settings', 'comparison', 'coordination', 'journal'],
  a: ['download', 'saveReport', 'savePdf'],
  svg: ['wires'],
  g: ['wireGroup', 'packetGroup'],
  dialog: [
    'reportDialog',
    'runDialog',
    'deleteDialog',
    'budgetDialog',
    'interventionDialog',
    'taxonomyDialog',
    'catalog'
  ],
  form: ['askForm'],
  table: ['historyTable'],
  tbody: ['historyRows']
} as const;
type Controls = typeof controlIds;
type ElementById = {
  [Tag in keyof Controls as Controls[Tag][number]]: Tag extends keyof HTMLElementTagNameMap
    ? HTMLElementTagNameMap[Tag]
    : Tag extends keyof SVGElementTagNameMap
      ? SVGElementTagNameMap[Tag]
      : never;
};

export function $<Id extends string>(id: Id): Id extends keyof ElementById ? ElementById[Id] : HTMLElement;
export function $(id: string): Element {
  const el = document.getElementById(id);
  if (!el) throw new Error('画面の要素がありません。 ' + id);
  return el;
}

export function make<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text: string | number = '',
  cls = ''
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  el.textContent = String(text);
  if (cls) el.className = cls;
  return el;
}

export function link(label: string, href: string) {
  const a = make('a', label);
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

export function table(target: string, head: string[], rows: (string | number | Node | null | undefined)[][]) {
  const el = make('table', '');
  for (const [i, cells] of [head, ...rows].entries()) {
    const row = el.insertRow();
    for (const value of cells) {
      const cell = make(i ? 'td' : 'th', '');
      cell.append(value instanceof Node ? value : String(value ?? '—'));
      row.append(cell);
    }
  }
  $(target).replaceChildren(el);
}

export function section(title: string, cls = 'panel-section') {
  const s = make('div', '', cls);
  s.append(make('h4', title));
  return s;
}

export function jump(text: string, click: () => void) {
  const b = make('button', text, 'jump');
  b.onclick = click;
  return b;
}
