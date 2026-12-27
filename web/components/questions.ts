import type {Brief, Journal, JournalSummary, Ledger, Report, ResponseRecord} from '../../src/contracts/index.ts';
import type {Recipient} from '../../src/shared/mentions.ts';
import {addressQuestion, recipients} from '../../src/shared/mentions.ts';
import {memberLabel, roleLabel} from '../../src/shared/roles.ts';
import {api, messageFor} from '../api.ts';
import {$, make} from '../dom.ts';
import {usd} from '../fleet/observatory.ts';
import type {Seek} from '../fleet/types.ts';
import {mentionPicker} from './mention-picker.ts';

interface View {
  id: string;
  follow: boolean;
  at?: number;
  loading?: boolean;
  sending?: boolean;
  comparison?: Brief['comparison'];
  ratings?: number;
  extra?: number;
}
type Current = Report & {follow: boolean};

const eventNo = (n: number) => 'E' + String(n).padStart(3, '0');
const suggestions: Record<string, string[]> = {
  fleet: [
    '今、誰が何をしていますか？',
    '残りの予算はいくらですか？',
    'どのモデルを使いましたか？',
    '実施した検査項目を教えてください。',
    '外部の Web 検索をしましたか？'
  ],
  Reporter: [
    '残りの予算はいくらですか？',
    'どのモデルを使いましたか？',
    '実施した検査項目を教えてください。',
    '外部の Web 検索をしましたか？'
  ],
  Manager: ['担当と編成の理由は何ですか？', 'どんな順番で進めましたか？', 'どのモデルを使いましたか？'],
  Router: ['モデルの配分をどう判断しましたか？'],
  Verifier: ['どの要件が確認できましたか？', '追加で必要な検査はありますか？'],
  Observer: ['検査項目を教えてください。', '担当別の費用はいくらですか？', '予算を積極的に使いましたか？'],
  agent: ['何を担当しましたか？', 'モデルと推論量は？', '費用はいくらですか？', '受けた指摘や検査結果は？']
};

export function questionPanel(
  seek: Seek,
  report: () => Current | undefined,
  refresh: () => void,
  updateAccount: (id: string, account: Ledger) => void,
  halt: () => void
) {
  const panel = $('questionPanel'),
    dialog = $('reportDialog'),
    select = $('questionTarget'),
    input = $('questionText');
  const submit = $('sendQuestion'),
    status = $('questionStatus'),
    log = $('questionLog'),
    toggle = $('askReporter');
  let current: View | null,
    members: JournalSummary[] = [],
    officers: Journal['officers'] = {},
    options: Recipient[] = [],
    timer: ReturnType<typeof setTimeout> | undefined;
  const closePicker = mentionPicker(
    input,
    $('mentionList'),
    () => options,
    target => {
      select.value = target;
      choose();
    }
  );
  function showAccount(account?: Ledger) {
    if (current && account) updateAccount(current.id, account);
    $('questionAccount').hidden = !account?.count;
    $('questionAccount').textContent = account?.count
      ? 'この実行の質問費(全時点) ' +
        usd(account.spent) +
        (account.pending ? ' · 未精算の予約を含みます。' : ' · 過去のレポートは変更しません。')
      : '';
  }
  function reference(seq: number) {
    const a = make('button', eventNo(seq) + ' ↗', 'small');
    a.type = 'button';
    a.title = '根拠のイベントに移動します。';
    a.onclick = () => {
      dialog.close();
      seek(seq);
    };
    return a;
  }
  function item(record: ResponseRecord) {
    const card = make('article', '', 'qa-item');
    const target = record.target.replace(/^agent:/, '');
    const origin = target === 'fleet' ? 'Reporter' : target;
    const route = [origin, ...record.consulted.filter(role => role !== origin)]
      .map(id => {
        const agent = members.find(m => m.id === id);
        return agent ? memberLabel(agent) : roleLabel(id);
      })
      .join(' → ');
    const meta = make(
      'div',
      eventNo(record.seq) +
        ' · ' +
        (target === 'fleet' ? 'フリート全体 · ' : '') +
        route +
        (record.section ? ' / ' + record.section : ''),
      'qa-source'
    );
    const refs = make('div', '', 'qa-events');
    refs.append(...record.sources.map(reference));
    card.append(make('h4', record.question), meta, make('p', record.answer, record.known ? '' : 'warn'), refs);
    if (record.participants?.length) {
      const group = make('details', '', 'qa-members');
      group.append(
        make('summary', '参照した個体(' + record.participants.length + ')'),
        make('p', record.participants.map(id => '@' + id).join('　'))
      );
      card.append(group);
    }
    const bill = record.inference;
    card.append(
      make(
        'p',
        (record.method === 'model' ? 'モデルによる回答' : '記録からの回答') +
          (bill
            ? ' · ' +
              bill.model +
              (bill.effort ? ' · effort ' + bill.effort : '') +
              ' · ' +
              usd(bill.cost ?? 0) +
              (bill.reserved ? ' · 未精算 ' + usd(bill.reserved) : '')
            : '') +
          (record.reason ? '　' + record.reason : ''),
        'dim'
      )
    );
    log.prepend(card);
  }
  function choose(keep = false) {
    const agent = members.find(m => 'agent:' + m.id === select.value);
    $('questionHint').textContent =
      '「@」で質問先を選べます。' +
      (agent
        ? 'この個体の作業履歴だけを参照します。'
        : select.value === 'fleet'
          ? 'Reporter が各個体の記録をまとめて回答します。'
          : select.value === 'Reporter'
            ? '報告にない情報は Manager や Observer の記録を参照します。'
            : roleLabel(select.value) + ' の記録を参照します。');
    const journal = $('journal');
    const entries = agent?.entries ?? officers[select.value] ?? [];
    journal.hidden = !entries.length;
    if (!keep) journal.open = false;
    if (!keep) status.textContent = '';
    const list = $('journalList');
    const scroll = keep ? list.scrollTop : 0;
    list.replaceChildren();
    if (entries.length) {
      journal.querySelector('summary')!.textContent =
        (agent ? 'この個体' : roleLabel(select.value)) + 'の作業履歴(' + entries.length + ' 件)';
      for (const e of entries.toReversed()) {
        const row = make('div', '', 'journal-row');
        const text = '仕様 v' + e.rev + ' / 反復 ' + e.iteration + (e.task ? ' / ' + e.task : '');
        const facts = make('div');
        facts.append(make('span', text, 'dim'), make('p', e.text));
        row.append(reference(e.seq), facts);
        list.append(row);
      }
      list.scrollTop = scroll;
    }
    const prompts = [...(suggestions[agent ? 'agent' : select.value] ?? [])];
    if (['Reporter', 'fleet'].includes(select.value)) {
      if (current?.comparison) prompts.unshift('改善前の画面と何が変わりましたか？');
      if (current?.ratings) prompts.push('評価のグラフの読み方は？');
      if (current?.extra) prompts.push('改善の追加費用はいくらですか？');
    }
    if (agent?.roles.includes('Researcher')) prompts.unshift('調査結果と出典は？');
    if (agent?.entries.some(e => e.type === 'review')) prompts.unshift('どんな指摘をしましたか？');
    if (keep && $('suggestQuestions').dataset.items === JSON.stringify(prompts)) return;
    $('suggestQuestions').dataset.items = JSON.stringify(prompts);
    $('suggestQuestions').replaceChildren(
      ...prompts.map(text => {
        const b = make('button', text, 'small');
        b.type = 'button';
        b.onclick = () => {
          input.value = text;
          input.focus();
        };
        return b;
      })
    );
  }
  function hide() {
    clearTimeout(timer);
    timer = undefined;
    closePicker();
    current = null;
    members = [];
    options = [];
    officers = {};
    toggle.textContent = '質問する';
    toggle.ariaExpanded = 'false';
    panel.hidden = true;
    $('questionTitle').hidden = true;
    dialog.setAttribute('aria-labelledby', 'reportTitle');
    $('reportContent').hidden = false;
    input.value = '';
    select.replaceChildren();
    log.replaceChildren();
    $('journalList').replaceChildren();
    status.textContent = '';
    dialog.scrollTop = 0;
    refresh();
  }
  function busy(value: boolean) {
    submit.disabled = select.disabled = input.readOnly = value;
    for (const b of $('suggestQuestions').querySelectorAll('button')) b.disabled = value;
  }
  // Refresh the open roster after joins, without discarding a draft,
  // changing its recipient, or moving a replay to a newer checkpoint.
  async function load(request: View, selected: Current, target?: string) {
    const initial = target !== undefined;
    request.loading = true;
    try {
      const view = await api.questions(request.id, selected.seq);
      if (request !== current || request.sending) return;
      request.at = view.seq;
      request.comparison = selected.brief?.comparison;
      request.ratings = selected.brief?.ratings?.length;
      request.extra = selected.observer?.improvements?.length;
      members = view.members;
      officers = view.officers ?? {};
      const next = recipients(members, officers);
      const choice = target ?? select.value;
      if (initial || JSON.stringify(next) !== JSON.stringify(options)) {
        options = next;
        select.replaceChildren(...options.map(o => new Option('@' + o.handle + '　' + o.label, o.target)));
        select.value = choice;
        if (!select.value) throw Error('この時点の質問先を選べません。');
      }
      $('questionCharge').textContent =
        selected.live === false
          ? '保存した記録から回答します。外部モデルの利用料金は発生しません。'
          : '実モデルで回答する場合は利用料金が発生し、この実行の残予算から差し引きます。';
      $('questionCharge').classList.toggle('warn', selected.live !== false);
      $('questionScope').textContent =
        (!request.follow
          ? '履歴を再生中です。表示時点までの記録を使います。'
          : ['running', 'pausing', 'paused'].includes(selected.status)
            ? '送信時点の最新の記録を使います。'
            : 'この実行の記録を使います。') +
        '　参照時点 ' +
        eventNo(view.seq);
      choose(!initial);
      if (initial) {
        showAccount(view.account);
        for (const record of view.records) item(record);
        busy(false);
        input.focus({preventScroll: true});
      }
    } catch (e) {
      if (request === current) status.textContent = messageFor(e);
    } finally {
      request.loading = false;
      if (request === current && request.at === selected.seq) update();
    }
  }
  function update() {
    const request = current;
    if (!request?.follow || request.sending || timer || request.loading || !request.at) return;
    const next = report();
    if (next?.id !== request.id || next.seq <= request.at) return;
    timer = setTimeout(async () => {
      timer = undefined;
      const selected = report();
      if (current !== request || request.sending || selected?.id !== request.id) return;
      await load(request, selected);
    }, 400);
  }
  function open(target = 'fleet') {
    const selected = report();
    if (!selected) return;
    if (!selected.follow) halt();
    current = {id: selected.id, follow: selected.follow};
    toggle.textContent = dialog.open ? '報告に戻る' : 'レポートを開く';
    toggle.ariaExpanded = 'true';
    panel.hidden = false;
    $('questionTitle').hidden = false;
    dialog.setAttribute('aria-labelledby', 'questionTitle');
    $('reportContent').hidden = true;
    $('questionScope').textContent = $('questionCharge').textContent = '';
    if (!dialog.open) dialog.showModal();
    status.textContent = '記録を確認しています…';
    showAccount();
    busy(true);
    log.replaceChildren();
    $('suggestQuestions').replaceChildren();
    $('journal').hidden = true;
    dialog.scrollTop = 0;
    load(current, selected, target);
  }
  $('askForm').onsubmit = async event => {
    event.preventDefault();
    const request = current;
    if (!request || submit.disabled) return;
    closePicker();
    try {
      const {target, question} = addressQuestion(input.value, options, select.value);
      if (!question || question.length > 500) throw Error('質問は1～500文字で入力してください。');
      if (select.value !== target) {
        select.value = target;
        choose();
      }
      input.value = question;
      request.sending = true;
      busy(true);
      status.textContent = '根拠を確認しています…';
      const record = await api.ask(request.id, {
        at: request.at,
        latest: request.follow,
        question,
        target,
        requestId: crypto.randomUUID()
      });
      if (request !== current) return;
      if (record.account) showAccount(record.account);
      item(record);
      input.value = '';
      status.textContent = '';
      log.firstElementChild?.scrollIntoView({block: 'nearest'});
    } catch (e) {
      if (request === current) status.textContent = messageFor(e);
    } finally {
      if (request === current) {
        request.sending = false;
        busy(false);
        update();
      }
    }
  };
  select.onchange = () => choose();
  toggle.onclick = () => (panel.hidden ? open() : hide());
  dialog.addEventListener('close', () => {
    if (current) hide();
  });
  return {open, update};
}
