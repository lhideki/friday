import {isDeepStrictEqual as same} from 'node:util';
import type {
  Assessed,
  Files,
  Objective,
  PredictionData,
  PredictionMetrics,
  Ranking,
  ValidationRow
} from '../../../contracts/index.ts';
import {readTable} from '../tabular.ts';
import {goalLabel, goalResult, metricNames} from './data.ts';
import {partition, rank, resultsCSV, score, selectedCandidate} from './experiment.ts';
import {replayGenerated} from './tool-experiment.ts';

const pct = (value: number) => (value * 100).toFixed(2) + '%';
const points = (delta: number) =>
  (Math.abs(delta) * 100).toFixed(2) + 'ポイント' + (delta < 0 ? '下回りました。' : '上回りました。');

export function predictionReport(m: PredictionMetrics) {
  const v = m.validation,
    p = m.predictions;
  const best = selectedCandidate(m.candidates, m.selected);
  const title = m.dataset + ' の推論結果';
  const metric = metricNames[m.metric];
  const objective = m.objective;
  const summary =
    (objective ? '目標 ' + goalLabel(objective) + ' は' + (objective.achieved ? '達成' : '未達') + 'です。' : '') +
    'モデル選択に使わなかった ' +
    v.count +
    ' 件での' +
    metric +
    'は ' +
    v[m.metric].toFixed(4) +
    ' です。' +
    m.development +
    ' 件を使った交差検証では「' +
    m.model +
    '」が' +
    metric +
    ' ' +
    pct(best[m.metric]) +
    ' で最上位でした。最終評価では ' +
    v.correct +
    ' 件が正解で、正解率は ' +
    pct(v.accuracy) +
    ' でした。';
  const section = (heading: string, body: string, topic: string) => ({heading, body, topic});
  const sections = [
    section(
      '予測結果',
      m.train +
        ' 件すべてを使って選択したモデルを再学習しました。正解がない ' +
        p.count +
        ' 件の「' +
        m.target +
        '」を予測し、' +
        m.labels[1] +
        '(1)は ' +
        p.positive +
        ' 件、' +
        m.labels[0] +
        '(0)は ' +
        p.negative +
        ' 件になりました。これらは予測値です。予測用データの正解率や外部ランキングは未確認です。',
      'prediction'
    ),
    section(
      '最終評価',
      '多数派だけを選んだ場合の正解率は ' +
        pct(m.baseline.accuracy) +
        ' です。' +
        (v.accuracy === m.baseline.accuracy
          ? '採用モデルも同じ正解率でした。'
          : '採用モデルはこの値を ' + points(v.accuracy - m.baseline.accuracy)) +
        'クラス1の適合率は ' +
        pct(v.precision) +
        '、再現率は ' +
        pct(v.recall) +
        '、F1 は ' +
        v.f1.toFixed(4) +
        ' です。' +
        '真陽性 ' +
        v.tp +
        ' 件、真陰性 ' +
        v.tn +
        ' 件、偽陽性 ' +
        v.fp +
        ' 件、偽陰性 ' +
        v.fn +
        ' 件でした。',
      'evaluation'
    ),
    section(
      '選択の根拠',
      m.candidates.length +
        ' 候補を同じ層化 ' +
        m.folds +
        ' 分割で比較しました。各行を1回ずつ検証側に回し、' +
        '全分割を合わせた' +
        metric +
        'を優先しました。同率なら先に登録した候補を選びます。' +
        'この比較範囲での結果です。未知のデータで最高性能を保証するものではありません。',
      'selection'
    ),
    section(
      '検証方法',
      '最初にラベルの比率を保って約 ' +
        Math.round(m.holdoutFraction * 100) +
        '% を最終評価用に取り置きました。' +
        'ID と目的変数は特徴量から除外しました。' +
        (m.toolAttempts
          ? '検証用の正解は生成した処理に渡さず、最初の分割を別のシェルで再実行して出力の一致を確認しました。'
          : '欠損値の補完や語彙の選択は学習側だけで行いました。') +
        '乱数シードは ' +
        m.seed +
        '、判定のしきい値は ' +
        m.threshold +
        ' です。正解率は行単位です。同じグループに属する行の独立性は保証しません。',
      'method'
    ),
    section(
      '保存ファイル',
      'submission.csv は ID と予測値、predictions.csv はクラス1の推定スコアも含みます。' +
        '候補の成績は cv-results.csv、分割別の予測は oof.csv、最終評価の正解と予測は validation.csv、設定と指標は metrics.json で確認できます。',
      'files'
    ),
    section(
      'データの出典',
      m.source ? '登録データの固定版を使用しました。\n' + m.source : 'ご指定の学習用と予測用の表を使用しました。',
      'source'
    )
  ];
  const extra = m.candidates.filter(c => c.extra);
  if (extra.length) {
    const original = Math.max(...m.candidates.filter(c => !c.extra && !c.adaptive).map(c => c[m.metric]));
    const delta = Math.max(...extra.map(c => c[m.metric])) - original;
    sections.splice(
      3,
      0,
      section(
        '探索範囲を広げた結果',
        '予算に余裕があったため、ロジスティック回帰の正則化の強さを標準の 0.01 に加えて ' +
          extra.map(c => c.penalty).join('、') +
          ' でも比較しました。標準の候補群で最も高い交差検証の' +
          metric +
          'は ' +
          pct(original) +
          ' です。' +
          (delta > 0 ? '追加候補はこの値を ' + points(delta) : 'この値を上回る追加候補はありませんでした。') +
          '最終評価用のデータは比較に使っていません。',
        'search'
      )
    );
  }
  if (m.search) {
    const trials = m.search.trials;
    const highlights = trials.length > 10 ? trials.filter(t => t.accepted).slice(-6) : trials;
    sections.splice(
      3,
      0,
      section(
        '自己改善の結果',
        '開発用データの誤りを手がかりに ' +
          trials.length +
          ' 件の別案を試し、' +
          trials.filter(t => t.accepted).length +
          ' 回、交差検証の' +
          metric +
          'を更新しました。' +
          m.search.stop +
          (m.toolAttempts
            ? '生成を ' +
              m.search.attempts +
              ' 回試み、判定値を延べ ' +
              m.search.thresholds +
              ' 通り検証しました。' +
              '初案のしきい値 0.5 での成績は ' +
              m.search.initial?.toFixed(4) +
              '、探索後は ' +
              best[m.metric].toFixed(4) +
              ' です。' +
              '複数の設定を同じ開発用データで選ぶため、開発時の成績が高めに出る場合があります。'
            : '') +
          '最終評価用の正解は候補の選択に使っていません。' +
          (trials.length > 10 ? ' 更新例を抜粋します。全履歴は metrics.json にあります。' : '') +
          (highlights.length
            ? '\n' +
              highlights
                .map(
                  t =>
                    '別案' +
                    t.id.slice(5) +
                    '　' +
                    t.reason +
                    ' ' +
                    pct(t.before) +
                    ' → ' +
                    pct(t.value) +
                    (t.accepted ? '(更新)' : '(見送り)')
                )
                .join('\n')
            : ''),
        'optimization'
      )
    );
  }
  if (objective)
    sections.unshift(
      section(
        '目標の達成状況',
        goalLabel(objective) +
          ' に対し、最終評価は ' +
          objective.validation.toFixed(6) +
          ' です。' +
          (objective.achieved
            ? '目標を達成しました。'
            : objective.gap
              ? '目標未達です。境界値までの差は ' + objective.gap.toFixed(6) + ' です。'
              : '境界値と同じため、厳密に上回るという目標は未達です。') +
          'ファイルの検査合格と予測性能の達成は別に判定します。',
        'objective'
      )
    );
  if (m.toolAttempts) {
    const methods = m.candidates.map(c => c.name);
    sections.push(
      section(
        '検証した手法',
        (m.research ? 'Researcher の調査(' + m.research.sources.join('、') + ')を担当へ渡しました。' : '') +
          '担当が作成した処理を隔離シェルで実行しました。' +
          methods.slice(0, 8).join('、') +
          (methods.length > 8 ? ' など' : '') +
          'を比較しました。実際の処理は candidates.json、比較結果は cv-results.csv に記録しています。',
        'methods'
      )
    );
  }
  if (m.groupCheck?.unavailable)
    sections.push(section('グループを分けた場合', '補助評価の実行結果を確認できませんでした。', 'groups'));
  else if (m.groupCheck)
    sections.push(
      section(
        'グループを分けた場合',
        '開発用データの重複する文字列やカンマより前の共通部分を基に ' +
          m.groupCheck.groups +
          ' 群を作りました。同じ群をまたがない ' +
          m.groupCheck.folds +
          ' 分割で採用モデルを再確認すると、' +
          metric +
          'は ' +
          m.groupCheck[m.metric].toFixed(4) +
          ' でした。群は推定であり、実際の集団と一致する保証はありません。この補助結果は候補の選択には使っていません。',
        'groups'
      )
    );
  const label = (c: Assessed) =>
    c.adaptive
      ? '別案' + c.round
      : c.extra
        ? 'L2 ' + c.penalty
        : c.method === 'forest'
          ? 'RF・深さ ' + c.depth
          : c.name;
  const subset =
    m.candidates.length > 16 ? m.candidates.toSorted((a, b) => b[m.metric] - a[m.metric]).slice(0, 10) : m.candidates;
  const table = {
    title: '交差検証の成績' + (subset === m.candidates ? '' : '(上位10件)'),
    columns: ['候補', '正解数', '正解率', '適合率', '再現率', 'F1'],
    rows: subset.map(c => [
      (c.adaptive ? label(c) + '　' : '') + c.name,
      String(c.correct),
      pct(c.accuracy),
      pct(c.precision),
      pct(c.recall),
      c.f1.toFixed(4)
    ]),
    note: '適合率・再現率・F1 はクラス1が対象です。分母が0の場合は0としています。'
  };
  const comparison = {
    title: '候補ごとの交差検証結果 · ' + metric + '(%)',
    scale: 100,
    items: subset.map(c => ({name: label(c), value: Number((c[m.metric] * 100).toFixed(2))}))
  };
  return {title, summary, sections, table, comparison};
}

// Verification reads the persisted evidence, independently of model scores
// and report wording. All rows and IDs must match the original partitions.
export function predictionChecks(
  data: PredictionData,
  rounds: number,
  files: Files,
  check: (name: string, ok: boolean, tool: string, objective?: Objective) => void
) {
  const {spec, labeled, unlabeled} = data;
  const {holdout, folds} = partition(data);
  const table = (name: string) => readTable({name, text: files[name]}, {oofEvidence: name === 'oof.csv'});
  const oof = table('oof.csv');
  const rows: ValidationRow[] = oof.rows.map(([id, y, fold, ...values]) => ({
    id,
    y: Number(y),
    fold: Number(fold),
    ...Object.fromEntries(values.map((value, i) => [oof.columns[i + 3], Number(value)]))
  }));
  const saved: Ranking = JSON.parse(files['candidates.json']);
  const ranking = spec.toolAttempts ? replayGenerated(data, rows, saved) : rank(spec, rounds, rows);
  const options = ranking.results;
  const columns = ['id', 'y', 'fold', ...options.map(o => o.id)];
  if (spec.toolAttempts && ranking.search) columns.push(...ranking.search.trials.map(t => 'p_' + t.id));
  if (ranking.groupCheck && !ranking.groupCheck.unavailable) columns.push('groupFold', 'groupPrediction');
  const expected = folds.flatMap((fold, i) => fold.map(r => [r.id, String(r.y), String(i + 1)]));
  check(
    '評価用データは候補選択から除外され、開発用の各行は検証に1回だけ登場します',
    same(oof.columns, columns) &&
      same(
        oof.rows.map(r => r.slice(0, 3)),
        expected
      ) &&
      oof.rows.every((r, i) =>
        r.slice(3).every((v, j) => {
          const name = columns[j + 3];
          if (name.startsWith('p_')) return !!v.trim() && +v >= 0 && +v <= 1;
          return (name === 'groupFold' || v === '0' || v === '1') && String(rows[i][name]) === v;
        })
      ),
    'cap.fit'
  );
  const m: PredictionMetrics = JSON.parse(files['metrics.json']);
  const winner = selectedCandidate(options, ranking.best);
  const threshold = winner.threshold ?? spec.threshold;
  if (spec.searchPatience || spec.toolAttempts)
    check(
      '別案の評価、探索の終了理由、採用した判定値を再現しました',
      same(ranking.search, m.search) && threshold === m.threshold && m.initialThreshold === spec.threshold,
      'cap.fit'
    );
  check(
    '候補の全成績と採用モデルが分割ごとの予測に一致します',
    same(ranking, saved) &&
      same(m.groupCheck, ranking.groupCheck) &&
      resultsCSV(ranking.results) === files['cv-results.csv'] &&
      same(m.candidates, ranking.results) &&
      m.selected === ranking.best &&
      m.model === winner.name,
    'cap.fit'
  );
  const valid = table('validation.csv');
  const majority = Number(folds.flat().filter(r => r.y).length * 2 >= expected.length);
  const aligned = valid.rows.every(
    ([id, y, p, b], i) =>
      id === holdout[i]?.id && y === String(holdout[i].y) && ['0', '1'].includes(p) && b === String(majority)
  );
  const evaluate = (column: number) => score(valid.rows.map(r => ({y: Number(r[1]), predicted: Number(r[column])})));
  check(
    '最終評価の正解、混同行列と指標を元データから再集計しました',
    same(valid.columns, [spec.id, 'actual', 'predicted', 'baseline']) &&
      valid.rows.length === holdout.length &&
      aligned &&
      same(evaluate(2), m.validation) &&
      same(evaluate(3), m.baseline),
    'cap.predict'
  );
  if (spec.metricGoal) {
    const objective = goalResult(spec.metricGoal, winner, evaluate(2));
    check('性能目標の達成判定と最終評価の実測値が一致します', same(objective, m.objective), 'cap.predict', objective);
  }
  check(
    '入力の識別情報、分割数と学習件数が一致します',
    (Object.keys(spec) as (keyof typeof spec)[]).every(k => same(m[k], k === 'threshold' ? threshold : spec[k])) &&
      m.development === expected.length &&
      m.rounds === rounds &&
      expected.length + valid.rows.length === labeled.length,
    'cap.predict'
  );
  const submission = table('submission.csv'),
    scores = table('predictions.csv');
  check(
    '元の予測対象と同じ順序で、各 ID に 0 または 1 が1件ずつあります',
    same(submission.columns, [spec.id, spec.target]) &&
      submission.rows.length === unlabeled.length &&
      submission.rows.every(([id, y], i) => id === unlabeled[i].id && ['0', '1'].includes(y)),
    'cap.predict'
  );
  const positive = submission.rows.filter(r => r[1] === '1').length;
  check(
    '予測スコア、しきい値、予測値とクラス別件数が一致します',
    same(scores.columns, [spec.id, spec.target, 'probability1']) &&
      scores.rows.length === unlabeled.length &&
      scores.rows.every(
        ([id, y, p], i) =>
          p.trim() &&
          Number(p) >= 0 &&
          Number(p) <= 1 &&
          Number(y) === Number(Number(p) >= threshold) &&
          same([id, y], submission.rows[i])
      ) &&
      same(m.predictions, {positive, negative: unlabeled.length - positive, count: unlabeled.length}),
    'cap.predict'
  );
}
