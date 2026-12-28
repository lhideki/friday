import {documentProse} from '../../src/shared/document-prose.ts';
import {make} from '../dom.ts';

export function proseView(value: string) {
  return documentProse(value).map(block => {
    if (block.kind === 'text') return make('p', block.value);
    const wrap = make('div', '', 'report-table-wrap prose-table');
    wrap.tabIndex = 0;
    wrap.setAttribute('role', 'region');
    wrap.setAttribute('aria-label', '本文の表');
    const table = make('table');
    const header = table.createTHead().insertRow();
    for (const column of block.columns) {
      const cell = make('th', column);
      cell.scope = 'col';
      header.append(cell);
    }
    const body = table.createTBody();
    for (const row of block.rows) {
      const tr = body.insertRow();
      for (const cell of row) tr.insertCell().textContent = cell;
    }
    wrap.append(table);
    return wrap;
  });
}
