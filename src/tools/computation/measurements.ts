import type {Calculation, Table} from '../../contracts/index.ts';

function requireTexts(texts?: string[]) {
  if (!texts) throw Error('計測する文章がありません。');
  return texts;
}
function requireTables(tables?: Table[]) {
  if (!tables) throw Error('集計する表がありません。');
  return tables;
}

export const tables: Record<string, (data: Pick<Calculation, 'texts' | 'tables'>) => Table> = {
  'cap.measure': ({texts}) => ({
    columns: ['入力', '文字数', '空白を除く文字数', '行数'],
    rows: requireTexts(texts).map((text, i) => [
      String(i + 1),
      String([...text].length),
      String([...text.replace(/\s/gu, '')].length),
      String(text.split(/\r\n?|\n/).length)
    ])
  }),
  'cap.frequency': ({texts}) => {
    const counts = new Map<string, number>();
    const tokenizer = new Intl.Segmenter('ja', {granularity: 'word'});
    for (const text of requireTexts(texts))
      for (const {segment, isWordLike} of tokenizer.segment(text.normalize('NFKC').toLowerCase()))
        if (isWordLike) counts.set(segment, (counts.get(segment) ?? 0) + 1);
    const rows = [...counts].sort((a, b) => b[1] - a[1]).map(([word, n]) => [word, String(n)]);
    return {columns: ['語', '回数'], rows};
  },
  'cap.profile': ({tables}) => ({
    columns: ['表', '項目', '行数', '空欄', '欠損率', '値の種類数'],
    rows: requireTables(tables).flatMap(({columns, rows}, i) =>
      columns.map((name, j) => {
        const values = rows.map(r => r[j].trim()).filter(Boolean);
        const missing = rows.length - values.length;
        return [
          String(i + 1),
          name,
          String(rows.length),
          String(missing),
          ((100 * missing) / rows.length).toFixed(2) + '%',
          String(new Set(values).size)
        ];
      })
    )
  })
};
