import type {RunSummary} from '../../src/contracts/index.ts';
import {api, messageFor} from '../api.ts';
import {$} from '../dom.ts';
import {statusLabels, usd} from '../fleet/observatory.ts';

type HistoryColumn = keyof RunSummary;
function compareRows(a: RunSummary, b: RunSummary, key: HistoryColumn) {
  const x = a[key],
    y = b[key];
  return typeof x === 'string' ? collator.compare(x, String(y)) : Number(x) - Number(y);
}

const date = new Intl.DateTimeFormat('ja-JP', {dateStyle: 'short', timeStyle: 'medium'});
const collator = new Intl.Collator('ja', {numeric: true});
const normalized = (value: string) => value.normalize('NFKC').toLowerCase();

export class HistoryDialog {
  readonly labels: Record<string, string>;
  readonly deleted: (ids: string[]) => Promise<void>;
  readonly dialog: HTMLDialogElement;
  readonly selected: Set<string>;
  readonly header: HTMLInputElement;
  key: HistoryColumn;
  order: number;
  saving: boolean = false;
  confirming: boolean = false;
  current: string = '';
  rows: RunSummary[] = [];
  anchor: number | null = null;
  visible: RunSummary[] = [];
  inputs: HTMLInputElement[] = [];

  constructor(labels: Record<string, string>, deleted: (ids: string[]) => Promise<void>) {
    this.deleted = deleted;
    this.labels = labels;
    this.dialog = $('deleteDialog');
    this.selected = new Set();
    this.header = $('historyAll');
    this.key = 'started';
    this.order = -1;
    this.dialog.oncancel = e => {
      if (this.saving) e.preventDefault();
    };
    $('dismissDelete').onclick = () => this.dialog.close();
    $('historySearch').oninput = $('historyStatus').onchange = $('historyMode').onchange = () => this.draw();
    $('selectAllRuns').onclick = () => this.selectAll(true);
    $('clearRuns').onclick = () => this.selectAll(false);
    this.header.onchange = () => this.selectAll(this.header.checked);
    $('reviewDelete').onclick = () => this.review(true);
    $('backToSelection').onclick = () => this.review(false);
    $('confirmDelete').onclick = () => this.remove();
    for (const th of document.querySelectorAll<HTMLTableCellElement>('#historyTable th[data-key]')) {
      const sort = th.querySelector('button');
      if (!sort) continue;
      sort.onclick = () => {
        this.order = this.key === th.dataset.key ? -this.order : 1;
        this.key = th.dataset.key as HistoryColumn;
        this.draw();
      };
    }
    $('deleteSheet').onkeydown = e => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'a' && !this.confirming) {
        e.preventDefault();
        this.selectAll(true);
      }
    };
  }

  async open(current: string) {
    this.current = current;
    this.rows = await api.history(true);
    this.selected.clear();
    if (this.rows.some(r => r.id === current && r.deletable)) this.selected.add(current);
    $('historySearch').value = $('historyMode').value = $('deleteError').textContent = '';
    $('historyStatus').replaceChildren(
      new Option('すべての状態', ''),
      ...[...new Set(this.rows.map(row => row.status))].map(s => new Option(statusLabels[s] || s, s))
    );
    this.review(false);
    this.dialog.showModal();
  }

  review(value: boolean) {
    this.confirming = value;
    $('historyFilters').hidden = $('selectionHelp').hidden = $('reviewDelete').hidden = value;
    $('backToSelection').hidden = $('confirmDelete').hidden = $('deleteWarning').hidden = !value;
    $('deleteTitle').textContent = value ? '選択した履歴を削除しますか？' : '削除する履歴を選択';
    this.header.hidden = value;
    this.draw();
    if (this.dialog.open) $(value ? 'backToSelection' : 'historySearch').focus();
  }

  draw() {
    const status = $('historyStatus').value,
      mode = $('historyMode').value;
    const query = normalized($('historySearch').value.trim());
    const {key, order} = this;
    this.anchor = null;
    this.visible = this.rows
      .filter(row =>
        this.confirming
          ? this.selected.has(row.id)
          : (!status || row.status === status) &&
            (!mode || mode === (row.local ? 'local' : row.live ? 'live' : 'mock')) &&
            normalized(row.id + ' ' + row.mission).includes(query)
      )
      .sort((a, b) => order * compareRows(a, b, key));
    const allowed = new Set(this.visible.filter(row => row.deletable).map(row => row.id));
    for (const id of this.selected) if (!allowed.has(id)) this.selected.delete(id);
    for (const th of document.querySelectorAll<HTMLTableCellElement>('#historyTable th[data-key]')) {
      th.setAttribute('aria-sort', th.dataset.key !== key ? 'none' : order === 1 ? 'ascending' : 'descending');
    }
    const body = $('historyRows');
    body.replaceChildren();
    this.inputs = [];
    for (const [i, row] of this.visible.entries()) {
      const tr = body.insertRow();
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.value = row.id;
      box.setAttribute('aria-label', row.id.slice(0, 8) + ' ' + row.mission);
      box.disabled = !row.deletable || this.confirming;
      tr.insertCell().append(box);
      tr.classList.toggle('protected', !row.deletable);
      if (row.id === this.current) tr.classList.add('current');
      const values = [
        date.format(row.started),
        row.mission,
        statusLabels[row.status] || row.status,
        row.local ? 'LOCAL' : row.live ? 'LIVE' : 'MOCK',
        this.labels[row.strategy] || row.strategy,
        usd(row.cost),
        row.id.slice(0, 8)
      ];
      for (const value of values) {
        const cell = tr.insertCell();
        cell.textContent = cell.title = value;
      }
      tr.cells[tr.cells.length - 1].title = row.id;
      this.inputs.push(box);
      tr.onclick = e => {
        if (box.disabled || this.saving) return;
        const checked = e.target === box ? box.checked : !this.selected.has(row.id);
        const first = e.shiftKey && this.anchor !== null ? this.anchor : i;
        for (let index = Math.min(i, first); index <= Math.max(i, first); index++) {
          const r = this.visible[index];
          if (r.deletable) checked ? this.selected.add(r.id) : this.selected.delete(r.id);
        }
        this.anchor = i;
        this.update();
      };
    }
    if (!this.visible.length) {
      const cell = body.insertRow().insertCell();
      cell.colSpan = 8;
      cell.textContent = '対象の実行履歴がありません';
    }
    $('deleteSheet').scrollTop = 0;
    this.update();
  }

  selectAll(value: boolean) {
    this.anchor = null;
    this.selected.clear();
    if (value) for (const row of this.visible) if (row.deletable) this.selected.add(row.id);
    this.update();
  }

  update() {
    const n = this.selected.size,
      count = this.visible.filter(row => row.deletable).length;
    for (const input of this.inputs) {
      input.checked = this.selected.has(input.value);
      input.closest('tr')?.classList.toggle('checked', input.checked);
    }
    this.header.checked = count > 0 && count === n;
    this.header.indeterminate = n > 0 && n < count;
    this.header.disabled = $('selectAllRuns').disabled = !count;
    $('clearRuns').disabled = $('reviewDelete').disabled = !n;
    $('confirmDelete').textContent = n + ' 件を削除';
    $('deleteSummary').textContent =
      '選択 ' + n + ' 件　/　表示 ' + this.visible.length + ' 件　/　全 ' + this.rows.length + ' 件';
  }

  async remove() {
    if (this.saving || !this.confirming || !this.selected.size) return;
    this.saving = true;
    const buttons = [$('confirmDelete'), $('dismissDelete'), $('backToSelection')];
    for (const button of buttons) button.disabled = true;
    const ids = [...this.selected];
    try {
      await api.remove(ids);
    } catch (e) {
      $('deleteError').textContent = messageFor(e);
      return;
    } finally {
      this.saving = false;
      for (const button of buttons) button.disabled = false;
    }
    this.dialog.close();
    this.rows = [];
    this.visible = [];
    this.inputs = [];
    $('historyRows').replaceChildren();
    this.selected.clear();
    await this.deleted(ids);
  }
}
