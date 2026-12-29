import type {Files, Plan, PredictionMetrics} from '../../contracts/index.ts';
import {metricNames} from '../../shared/metric-labels.ts';
import {selectedCandidate} from './prediction/experiment.ts';
import {readTable} from './tabular.ts';

interface Insight {
  topic: string;
  role: string;
  heading: string;
  reason: string;
  body: string;
}

const pct = (n: number) => (100 * n).toFixed(2) + '%';

// These are the only extra checks the Observer can request. No row data,
// column names or text fragments enter a request or an audit event.
export function computeInsights(plan: Plan, files: Files): Insight[] {
  if (!plan.delivery.assisted) return [];
  const items: Insight[] = [];
  const add = (topic: string, role: string, heading: string, reason: string, body: string) =>
    items.push({topic, role, heading, reason, body});
  for (const name of plan.delivery.goals ?? []) {
    if (name === 'metrics.json') {
      const {metric, selected, candidates, development, threshold, search}: PredictionMetrics = JSON.parse(files[name]);
      const best = selectedCandidate(candidates, selected);
      const low = Math.min(...best.folds),
        high = Math.max(...best.folds);
      if (high > low)
        add(
          'stability',
          'Reviewer',
          '分割ごとの安定性',
          '交差検証の分割による成績の差と解釈上の限界を確認します。',
          '開発用データの ' +
            best.folds.length +
            ' 分割で、採用モデルの' +
            metricNames[metric] +
            'は ' +
            best.folds.map(pct).join('、') +
            ' でした。最高と最低の差は ' +
            ((high - low) * 100).toFixed(2) +
            ' ポイントです。分割による変動の目安であり、未知のデータでの性能の保証ではありません。'
        );
      if (best.fp + best.fn)
        add(
          'mistakes',
          'UserReviewer',
          '開発時の誤判定',
          '見逃しと誤検出の件数を比べ、利用時に重視する点を確認します。',
          '開発用の ' +
            development +
            ' 件を各行の学習に使わなかったモデルで予測し、' +
            (best.fp + best.fn) +
            ' 件を誤判定しました。クラス1の見逃しは ' +
            (best.tp + best.fn) +
            ' 件中 ' +
            best.fn +
            ' 件、クラス0を1とした誤検出は ' +
            (best.tn + best.fp) +
            ' 件中 ' +
            best.fp +
            ' 件でした。最終評価用の件数とは分けて集計しています。'
        );
      if (search && candidates.filter(c => c.method !== 'majority').length >= 2) {
        // Ties and small score differences can hide large changes to
        // individual predictions. Only publish the aggregate counts.
        const next = candidates
          .filter(c => c.id !== selected && c.method !== 'majority')
          .sort((a, b) => b[metric] - a[metric])[0];
        const oof = readTable({name: 'oof.csv', text: files['oof.csv']}, {oofEvidence: true});
        const i = oof.columns.indexOf(selected),
          j = oof.columns.indexOf(next.id);
        const split = oof.rows.filter(row => row[i] !== row[j]);
        const wins = split.filter(row => row[i] === row[1]).length;
        if (split.length)
          add(
            'disagreement',
            'Reviewer',
            '上位候補の判定の違い',
            '採用候補と次点の候補で、判定が変わる開発用の件数を確認します。',
            '開発用の ' +
              development +
              ' 件のうち ' +
              split.length +
              ' 件で判定が分かれました。そのうち採用候補の正解は ' +
              wins +
              ' 件、次点の正解は ' +
              (split.length - wins) +
              ' 件です。採用基準は全件での' +
              metricNames[metric] +
              'です。'
          );
        const scores = readTable({name: 'predictions.csv', text: files['predictions.csv']}).rows;
        const near = scores.filter(row => Math.abs(Number(row[2]) - threshold) <= 0.05).length;
        if (near)
          add(
            'boundary',
            'UserReviewer',
            '判定値に近い予測',
            'しきい値を少し変えると結果が変わり得る件数を調べます。',
            '正解のない予測対象 ' +
              scores.length +
              ' 件中 ' +
              near +
              ' 件のスコアは、しきい値 ' +
              threshold +
              ' との差が 0.05 以内です。目視確認の優先順位を決める目安です。誤判定の件数は分かりません。'
          );
      }
      continue;
    }
    const {rows} = readTable({name, text: files[name]}, {allowEmpty: name === 'frequency.csv'});
    const sum = (i: number) => rows.reduce((total, r) => total + Number(r[i]), 0);
    if (name === 'profile.csv' && sum(3) > 0) {
      const affected = rows.filter(r => Number(r[3]) > 0);
      const worst = Math.max(...affected.map(r => Number(r[3]) / Number(r[2])));
      add(
        'missing',
        'Reviewer',
        '欠損の偏り',
        '欠損が集中する列と集計への影響を確認します。',
        '延べ ' +
          rows.length +
          ' 列のうち ' +
          affected.length +
          ' 列に空欄があります。全セルに占める空欄は ' +
          pct(sum(3) / sum(2)) +
          '、最も欠損の多い列の欠損率は ' +
          pct(worst) +
          ' です。'
      );
    }
    if (name === 'frequency.csv' && rows.length > 1 && Number(rows[0][1]) > 1) {
      const count = Number(rows[0][1]);
      add(
        'concentration',
        'UserReviewer',
        '頻出語の占める割合',
        '上位の語への集中と結果の読み方を確認します。',
        '最多の語は ' +
          rows.filter(r => Number(r[1]) === count).length +
          ' 種類あり、それぞれ全 ' +
          sum(1) +
          ' 語の ' +
          pct(count / sum(1)) +
          ' を占めます。1回だけ現れる語は ' +
          rows.filter(r => Number(r[1]) === 1).length +
          ' 種類です。'
      );
    }
    if (name === 'counts.csv' && sum(1) > sum(2))
      add(
        'spacing',
        'Reviewer',
        '空白と改行の影響',
        '空白と改行の扱いによって文字数が変わる範囲を確認します。',
        '空白や改行を除くと ' +
          (sum(1) - sum(2)) +
          ' 文字減ります。入力全体の ' +
          pct((sum(1) - sum(2)) / sum(1)) +
          ' に相当します。'
      );
  }
  return items;
}

export function insightSections(plan: Plan, files: Files) {
  if (!plan.improvements?.length) return [];
  const items = computeInsights(plan, files);
  return plan.improvements.map(key => {
    const item = items.find(f => f.topic === key);
    if (!item) throw Error('追加検査に必要な集計結果がありません。');
    const {topic, heading, body} = item;
    return {topic, heading, body};
  });
}
