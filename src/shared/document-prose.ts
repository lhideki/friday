import type {Table} from '../contracts/tables.ts';

export type ProseBlock = {kind: 'text'; value: string} | ({kind: 'table'} & Table);

// This is a deliberately restricted presentation parser, not an HTML or
// general Markdown interpreter. Only tables with an explicit separator and
// matching columns are recognized. All other content remains literal.
function cells(value: string): string[] {
  const result = [''];
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === '\\' && ['|', '\\'].includes(value[i + 1])) result[result.length - 1] += value[++i];
    else if (c === '|') result.push('');
    else result[result.length - 1] += c;
  }
  if (value.startsWith('|')) result.shift();
  if (result.at(-1) === '' && value.endsWith('|')) result.pop();
  return result.map(cell => cell.trim());
}

export function documentProse(value: string): ProseBlock[] {
  const lines = value.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ProseBlock[] = [];
  let pending: string[] = [];
  let fence: string | undefined;
  const flush = () => {
    if (pending.length) {
      blocks.push({kind: 'text', value: pending.join('\n')});
      pending = [];
    }
  };
  for (let i = 0; i < lines.length; ) {
    const line = lines[i].trim();
    const marker = line.match(/^(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && line === marker[1]) fence = undefined;
      pending.push(lines[i++]);
      continue;
    }
    const next = lines[i + 1]?.trim() ?? '';
    const columns = cells(line);
    const separator = cells(next);
    if (
      fence ||
      /^ {4}|^\t/.test(lines[i]) ||
      columns.length < 2 ||
      columns.length !== separator.length ||
      !separator.every(cell => /^:?-{3,}:?$/.test(cell))
    ) {
      pending.push(lines[i++]);
      continue;
    }

    const rows: string[][] = [];
    const outer = line.startsWith('|') && line.endsWith('|');
    let end = i + 2;
    while (end < lines.length) {
      let row = lines[end].trim();
      if (!row || !row.includes('|') || (outer && !row.startsWith('|'))) break;
      let last = end;
      // Models sometimes insert physical newlines inside a cell. Rejoin
      // only a clearly opened row, bounded by a closing pipe, and do not
      // swallow subsequent rows, paragraphs separated by blanks or fences.
      if (outer) {
        while (!row.endsWith('|') && last + 1 < lines.length && last - end < 8) {
          const more = lines[last + 1].trim();
          if (!more || /^(\||`{3,}|~{3,})/.test(more)) break;
          row += ' ' + more;
          last++;
        }
        if (!row.endsWith('|')) break;
      }
      const values = cells(row);
      if (values.length !== columns.length) break;
      rows.push(values);
      end = last + 1;
    }
    if (!rows.length) {
      pending.push(lines[i++]);
      continue;
    }
    flush();
    blocks.push({kind: 'table', columns, rows});
    i = end;
  }
  flush();
  return blocks;
}
