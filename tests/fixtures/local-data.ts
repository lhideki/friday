import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, before} from 'node:test';
import {stringify} from 'yaml';
import {checksum} from '../../src/tools/digest.ts';

// Build independent, deterministic inputs in a fresh directory. Never
// require, read or overwrite the operator's catalog or training data.
export function useLocalData() {
  const previous = process.env.FRIDAY_DATA_DIR;
  const directory = mkdtempSync(join(tmpdir(), 'friday-data-'));
  after(() => {
    if (previous === undefined) delete process.env.FRIDAY_DATA_DIR;
    else process.env.FRIDAY_DATA_DIR = previous;
    rmSync(directory, {recursive: true, force: true});
  });
  before(() => {
    const key = 'sample-rows';
    const files: Record<string, string> = {};
    mkdirSync(join(directory, key));
    // Include improvements, ties and predictions close to the threshold.
    let seed = 10;
    const random = () => ((seed = Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
    for (const train of [true, false]) {
      const rows = Array.from({length: train ? 240 : 52}, (_, i) => {
        const a = Math.floor(100 * random()),
          b = random() < 0.5,
          c = Math.floor(5 * random());
        const row = [i + (train ? 1 : 241), a, b ? 'hi' : 'lo', c || ''];
        if (train) row.push(Number(a + Number(b) * 32 + c * 5 + random() * 65 > 116));
        return row.join(',');
      });
      const file = train ? 'train.csv' : 'query.csv';
      const text = ['RowKey,LocalLevel,LocalBand,LocalIndex' + (train ? ',Flag' : ''), ...rows].join('\n');
      writeFileSync(join(directory, key, file), text);
      files[file] = checksum(text);
    }
    const entry = {
      name: '検証標本',
      aliases: ['測定標本'],
      id: 'RowKey',
      target: 'Flag',
      labels: ['不通過', '通過'],
      files
    };
    writeFileSync(join(directory, 'catalog.yaml'), stringify({[key]: entry}));
    process.env.FRIDAY_DATA_DIR = directory;
  });
  return directory;
}
