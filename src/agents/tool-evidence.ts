import type {Run} from '../contracts/index.ts';

// Only the accepted draft and findings count. A replaced result or an
// older snapshot without a receipt gives no evidence either way.
export function writingToolEvidence(s: Run) {
  const read = (id: 'T2' | 'T3') => {
    const entry = s.writingTools?.[id];
    if (!entry || !s.done.includes(id) || !s.results[id] || entry.event_id !== s.results[id]) return;
    if (!['notOffered', 'unused', 'returned', 'failed'].includes(entry.outcome)) return;
    return entry.outcome;
  };
  const draft = read('T2');
  const findings = read('T3');
  if (!draft && !findings) return;
  return {
    draft,
    findings,
    scope:
      '原稿と所見の隔離シェルの利用記録です。returned は結果の受領だけで、正しさを保証しません。失敗や未使用を検算の根拠にしません。'
  };
}
