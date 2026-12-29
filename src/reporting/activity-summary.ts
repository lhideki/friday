import type {Report, Registry, RunEvent} from '../contracts/index.ts';
import {authoredDocument} from '../shared/report-layout.ts';
import {properties, publicLabel, type Evidence} from './activity-evidence.ts';
import type {Work} from './report-activity.ts';

const quoted = (label: string | undefined, fallback: string) => (label ? '「' + label + '」' : fallback);

function reading(e: RunEvent, self: boolean, title?: string) {
  const {target, issue, section, criterion, verdict} = e.reading!;
  const subject = (target === 'answer' ? '回答' : '報告書') + quoted(title, '');
  const problem = issue === 'evidence' ? '根拠の不一致' : issue === 'missing' ? '要件の欠落' : '意味の相違';
  if (verdict === 'unavailable') return subject + 'の査読を試みましたが、判定を確定できませんでした。';
  if (verdict === 'revise')
    return (
      subject +
      (self ? 'の自己査読' : 'の査読') +
      'で、' +
      (section ? '第' + section + '節の' : '') +
      (criterion ? '条件' + criterion + 'に関する' : '') +
      problem +
      'を指摘し、修正を求めました。'
    );
  return (
    subject + 'を元の依頼と受入条件に照らして' + (self ? '自己査読' : '査読') + 'し、修正を求める点はありませんでした。'
  );
}

function unfinished(work: Work, report: Report) {
  const {event: e} = work;
  const task =
    e.task === 'REPORTER'
      ? '報告書の作成'
      : e.task === 'READANSWER'
        ? '回答の査読'
        : e.task === 'READREPORT'
          ? '報告書の査読'
          : work.task?.webSearch
            ? '調査'
            : '作業';
  const outcome =
    e.type === 'invalid' || e.type === 'error'
      ? task + 'に失敗しました。'
      : e.type === 'blocked' || report.status === 'blocked'
        ? task + 'を保留しました。'
        : report.status === 'paused'
          ? task + 'を一時停止しました。'
          : task + 'を中断しました。';
  if (work.pending)
    return [
      outcome.replace('しました。', 'し、') +
        (report.observer.reserved ? '使用量が未精算のため予約額を保持しています。' : '使用量の精算を確認できません。')
    ];
  if (work.metered) return [outcome.replace('しました。', 'し、') + '使用量は精算済みですが、成果は未確定です。'];
  return [outcome];
}

const handoff = (work: Work) =>
  work.input ? 'この結果は' + (work.recipient ?? '後続担当') + 'への入力に含まれました。' : undefined;

function describe(work: Work, report: Report, registry: Registry, publicFacts: Evidence) {
  const {task, event: e} = work;
  const current = e.rev === report.rev && !work.discarded && !work.simulated && !work.replaced;
  const published =
    current &&
    (report.retained
      ? e.iteration === report.retained.iteration
      : report.status === 'completed' && !report.doubts.length && e.iteration === report.iteration);
  const facts = current && publicFacts.allowed ? publicFacts : undefined;
  const subject = quoted(facts?.title, '');
  const file = quoted(facts?.fileGoal(e), '');
  const topic = subject ? subject + 'の' : '';
  const sent = handoff(work);
  if (work.pending && (e.type === 'role_skipped' || e.type === 'final_review')) return unfinished(work, report);
  if (e.type === 'final_review' && e.reading)
    return [
      reading(
        e,
        work.self,
        e.reading.verdict !== 'clear' ? undefined : e.reading.target === 'answer' ? facts?.title : facts?.reportTitle
      )
    ];
  if (e.type === 'report_retry')
    return [
      work.self
        ? '報告書案の自己査読で修正が必要と判断しました。'
        : '報告書案は査読で差し戻され、修正を求められました。'
    ];
  if (e.type === 'report_candidate') return ['報告書案を提出しましたが、最終版としては確定していません。'];
  if (e.type === 'tool_declined') return ['共有ツールの申請を審査し、作成の依頼を見送りました。'];
  if (e.type === 'tool_requested') return ['共有ツールが必要と判断し、作成担当に依頼しました。'];
  if (e.type === 'role_skipped') return ['使用量を記録しましたが、有効な所見を確認できず、応答の採用を見送りました。'];
  if (e.type === 'role_opinion') {
    if (e.role === 'Router')
      return [
        e.definition
          ? '予約額を抑えるため、必要な能力を満たすモデルに配分を変更しました。'
          : '必要な能力とモデルの実績を照合し、当初の配分を維持しました。'
      ];
    if (e.role === 'Verifier') return [topic + '要件と検査記録を照合し、検証範囲について所見を提出しました。'];
    if (e.role === 'Observer') return [topic + '検査結果と残予算を確認し、改善方針について所見を提出しました。'];
    if (e.role === 'Reporter' && e.opinion?.document) {
      if (!published || JSON.stringify(e.opinion.document) !== JSON.stringify(authoredDocument(report)))
        return ['報告書の候補を作成しました。'];
      const section = facts?.reportHeading ? '「' + facts.reportHeading + '」の節を含む' : '';
      return ['執筆した' + section + '報告書' + quoted(facts?.reportTitle, '') + 'が最終版に採用されました。'];
    }
    if (e.role === 'Reporter') return [topic + '進捗と監査記録を基に、成果と今後の確認点を報告しました。'];
    return [topic + '検査記録に基づいて所見をまとめました。'];
  }
  if (e.type !== 'finish' || !task) return unfinished(work, report);
  const capability = Object.hasOwn(registry.concepts, task.cap) ? registry.concepts[task.cap].name : '担当作業';
  if (work.simulated || e.research?.simulated) return [capability + 'の手順を模擬しました。'];
  if (task.parallelFor) return ['比較用の別案を試しました。'];
  if (task.join?.toolRequest) {
    const request = task.join.toolRequest;
    const name = facts && (!e.receipt || e.receipt.name === request.name) ? publicLabel(request.name, 40) : undefined;
    const tool = name ? '共有ツール「' + name + '」' : '共有ツール';
    const purpose = name ? publicLabel(request.purpose, 54) : undefined;
    if (e.receipt) {
      const {passed, reused, checks} = e.receipt;
      if (!passed) return [tool + 'の検査で合格を確認できず、配布を見送りました。'];
      const cases = Number.isSafeInteger(checks) && checks > 0 ? checks + '件の入出力例で' : '';
      return [
        reused
          ? '保存版の' + tool + 'を' + cases + '再検査し、合格を確認して再利用しました。'
          : tool + 'を' + cases + '検査し、配布を承認しました。',
        sent
      ];
    }
    if (e.support) return [tool + 'の作成を試みましたが、検査に渡せる候補を作成できませんでした。'];
    if (!work.staged) return [tool + 'の作業を終えましたが、作成や配布を裏付ける記録がありません。'];
    const checked = work.inspection?.receipt;
    const action = checked?.reused
      ? '保存版の' + tool + 'を再検査のため検査担当に渡しました。'
      : work.generated
        ? tool + 'を作成し、独立検査に渡しました。'
        : tool + 'を検査担当に渡しました。';
    const outcome = !purpose
      ? checked
        ? '公開可能な用途は確認できません。'
        : '公開可能な用途と検査結果は未確認です。'
      : !checked
        ? '検査結果は未確認です。'
        : !checked.passed
          ? '検査で承認されず、配布は見送られました。'
          : checked.reused
            ? '再検査に合格して再利用されました。'
            : '検査に合格し、配布が承認されました。';
    return [(purpose ? '「' + purpose + '」という仕様で' : '') + action, outcome];
  }
  if (e.research) {
    const record = facts?.research(e);
    if (!record)
      return ['調査で出典を' + e.research.citations + '件記録しました。', '公開できる調査内容は確認できません。'];
    const focus = record.focus ? '「' + record.focus + '」について' : '';
    if (!record.source) return [focus + '調査しました。', '公開可能な出典名と調査結果は確認できません。'];
    const source = '「' + record.source + '」';
    return [
      focus +
        source +
        'を参照し、' +
        (record.finding ? '「' + record.finding + '」と報告しました。' : '出典を記録しました。'),
      record.finding ? sent : '出典に対応する短い要約は確認できません。'
    ];
  }
  const checks = e.reports ?? e.support?.checks;
  if (checks?.length) {
    const passed = checks.filter(c => c.ok).length;
    const criteria = properties(checks);
    const outcome =
      passed === checks.length
        ? checks.length === 1
          ? '検査に合格しました。'
          : checks.length + '件すべてが合格しました。'
        : checks.length + '件中' + (checks.length - passed) + '件が未達でした。';
    if (e.support)
      return [
        topic + (criteria || '使いやすさ') + 'に関する検査結果を読み、利用者の視点から所見を提出しました。',
        outcome
      ];
    return [topic + (criteria || '受入条件') + 'を確認し、' + outcome];
  }
  if (e.files?.includes('answer.json')) {
    const answer = '回答' + quoted(facts?.title, '');
    const heading = facts?.heading ? '「' + facts.heading + '」の節を含む' : '';
    return [
      published && (report.brief?.answer || report.retained?.format === 'text')
        ? heading +
          answer +
          'を編集し、' +
          (report.retained ? '直前の合格版として保持されました。' : '最終版に採用されました。')
        : '回答を編集しました。'
    ];
  }
  if (e.files?.includes('artifact.txt')) {
    const type =
      work.format ??
      (published ? report.brief?.file?.match(/\.(html|css|txt|js|json|csv|md|py)$/i)?.[1]?.toUpperCase() : undefined);
    const product = (type ?? '') + 'ファイル';
    const spec = file ? file + 'という仕様で' : '';
    return [
      published && (report.brief?.file || report.retained?.format === 'file')
        ? spec +
          '作成した' +
          product +
          'が' +
          (report.retained ? '直前の合格版として保持されました。' : '最終版に採用されました。')
        : spec + product + 'を作成しました。',
      sent
    ];
  }
  if (e.files?.includes('spec.json'))
    return [
      file
        ? file + 'という要件を整理し、制作手順を設計しました。'
        : topic + '要件を整理し、作成と検査の方針を定めました。',
      sent
    ];
  if (e.files?.includes('draft.json')) return [topic + '原稿を執筆しました。', sent];
  if (e.files?.includes('findings.json')) return [topic + '論点を整理しました。', sent];
  if (e.files?.includes('criteria.json'))
    return [(facts?.operations(e) ?? '成果物の受入条件') + 'を確認する試験手順を設計しました。', sent];
  if (e.files?.includes('advice.json')) return [topic + '設計と進め方について助言しました。', sent];
  if (e.files?.includes('review.json')) return [topic + '作業記録を確認し、技術面の所見を提出しました。', sent];
  if (e.files?.includes('frequency.csv')) return ['語の出現頻度を集計し、一覧にまとめました。'];
  if (e.files?.includes('counts.csv')) return ['文章の文字数を計測し、集計結果を保存しました。'];
  if (e.files?.includes('README.md')) return ['成果物の使い方を説明する手順書を作成しました。'];
  return [capability + 'を完了しました。', sent ?? '詳細を示せる公開記録はありません。'];
}

// A person may hold several duties. Keep corrections, interruptions and final
// contributions ahead of repeated routine steps, without exposing raw text.
export function summarize(jobs: Work[], report: Report, registry: Registry, facts: Evidence) {
  const readings = jobs.filter(
    w => w.event.type === 'final_review' && w.event.rev === report.rev && !w.discarded && !w.self
  );
  const revision = readings.findLast(w => w.event.reading?.verdict === 'revise');
  if (revision) {
    const check = readings.find(
      w => w.event.seq > revision.event.seq && w.event.reading?.target === revision.event.reading?.target
    );
    if (check) {
      const first = reading(revision.event, false);
      const follow =
        check.event.reading?.verdict === 'clear'
          ? '修正版を再査読し、追加で修正を求める点はありませんでした。'
          : '再査読では' + reading(check.event, false);
      return {summary: first + follow, sources: [revision.event.seq, check.event.seq]};
    }
  }
  const reviewed = readings.filter(w => w.event.iteration === report.iteration);
  if (
    reviewed.length === 2 &&
    reviewed.every(w => w.event.reading?.verdict === 'clear') &&
    new Set(reviewed.map(w => w.event.reading?.target)).size === 2
  ) {
    const title = quoted(facts.title, '');
    return {
      summary: '回答' + title + 'と報告書を元の依頼と受入条件に照らして査読し、修正を求める点はありませんでした。',
      sources: reviewed.map(w => w.event.seq)
    };
  }
  const current = jobs.filter(j => !j.replaced && !j.discarded && j.event.rev === report.rev);
  const made = (name: string) => current.some(j => j.event.files?.includes(name));
  const statements = new Map<string, {text: string; detail?: string; job: Work; priority: number}>();
  for (const job of jobs) {
    const e = job.event;
    let [text, detail] = describe(job, report, registry, facts);
    if (!text) continue;
    if (
      e.files?.includes('answer.json') &&
      current.includes(job) &&
      !job.simulated &&
      report.status === 'completed' &&
      !report.doubts.length &&
      report.brief?.answer
    ) {
      if (made('counts.csv') && made('frequency.csv'))
        text = '文字数と語の頻度を集計し、実測結果をまとめた回答が最終版に採用されました。';
      else if (made('draft.json') && made('findings.json'))
        text =
          '原稿の執筆から論点整理、編集までを担当し、回答' + quoted(facts.title, '') + 'が最終版に採用されました。';
    }
    let priority = 0;
    if (job.discarded) {
      priority = 3;
      if (report.retained && e.iteration > report.retained.iteration) text = '追加改善では、' + text;
      else text = '追加改善では試行した案が不採用になりました。';
    } else if (job.reused) {
      priority = 2;
      text = '旧版で' + text;
      detail = 'この成果は再実行せずに再利用されました。';
    } else if (e.rev !== report.rev) text = '旧版で' + text;
    else if (job.replaced) {
      priority = 2;
      text = '前の試行で' + text;
    } else if (
      e.type === 'final_review' ||
      e.type === 'role_opinion' ||
      e.research ||
      e.receipt ||
      job.task?.join?.toolRequest ||
      e.files?.includes('answer.json') ||
      e.files?.includes('artifact.txt')
    )
      priority = 3;
    else if (e.type === 'tool_requested' || e.type === 'tool_declined') priority = 2;
    else if (e.type !== 'finish') priority = 4;
    else if (e.files?.includes('spec.json')) priority = 1;
    statements.set(text, {text, detail, job, priority});
  }
  const selected = [...statements.values()]
    .sort((a, b) => b.priority - a.priority || b.job.event.seq - a.job.event.seq)
    .slice(0, 2)
    .sort((a, b) => a.job.event.seq - b.job.event.seq);
  const sources = new Set(selected.map(s => s.job.event.seq));
  if (selected.length === 1) {
    const {job, detail} = selected[0];
    const source = job.reused ?? (detail === handoff(job) ? job.input : job.inspection?.seq);
    if (detail && source) sources.add(source);
  }
  const summary = selected.map(s => s.text).join('') + (selected.length === 1 ? (selected[0].detail ?? '') : '');
  return {summary, sources: [...sources].sort((a, b) => a - b)};
}
