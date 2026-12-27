import {fakeProvider} from './research-fixture.ts';

interface Item {
  id: number;
  title: string;
  done: boolean;
  priority: 'high' | 'normal' | 'low';
  due: string;
}
interface State {
  lang: string;
  items: Item[];
  serial: number;
  editing: number;
  filter: string;
  query: string;
  undo: {index: number; item: Item} | null;
  warning: boolean;
}
interface Action {
  action: string;
  key: string;
  value: string;
  fields: Pick<Item, 'title' | 'due' | 'priority'>;
}
// Recorded model-shaped inputs to acceptance tests. No application code in
// src/ loads this test module. All controls and behavior are part of replies.
const step = (op: string, id = '', value = '') => ({op, id, value});
const add = [step('fill', 'title', 'Review docs'), step('click', 'submit')];
const design = {
  title: 'Orbit',
  summary: 'タスクを作成し、期限や優先度と進捗を管理します。日本語と英語で同じデータを編集できます。',
  languages: ['ja', 'en'],
  initial: JSON.stringify({items: [], serial: 0, filter: 'all', query: '', editing: 0, undo: null, warning: false}),
  actions: [
    ['save', 'title、due、priorityでタスクを作成・更新します。空欄なら警告します。'],
    ['toggle', 'key で指定したタスクの完了状態を切り替えます。'],
    ['edit', 'key のタスクをフォームに表示します。'],
    ['cancel', '編集を取り消します。'],
    ['remove', '選択したタスクを削除して undo に記録します。'],
    ['restore', '直前の削除を戻します。'],
    ['filter', 'すべて、未完了、完了から絞り込みます。'],
    ['query', 'タスク名を検索します。']
  ].map(([name, behavior]) => ({name, behavior})),
  criteria: [
    {
      requirement: 'タスク名、期限、優先度をリロード後も維持します',
      steps: [
        step('fill', 'title', '試験'),
        step('fill', 'due', '2027-01-25'),
        step('select', 'priority', 'high'),
        step('click', 'submit'),
        step('reload'),
        step('contains', 'list', '試験'),
        step('contains', 'list', '2027-01-25'),
        step('contains', 'list', '高')
      ]
    },
    {
      requirement: '英語で作成したタスクを日本語に切り替えても残します',
      steps: [
        step('click', 'en'),
        step('contains', 'submit', 'Add task'),
        ...add,
        step('contains', 'list', 'Review docs'),
        step('click', 'ja'),
        step('contains', 'submit', '追加'),
        step('contains', 'list', 'Review docs')
      ]
    },
    {
      requirement: '完了と未完了を絞り込めます',
      steps: [
        ...add,
        step('click', 'toggle1'),
        step('click', 'open'),
        step('absent', 'row1'),
        step('click', 'done'),
        step('visible', 'row1')
      ]
    },
    {
      requirement: '編集、削除と取り消しが機能します',
      steps: [
        ...add,
        step('click', 'edit1'),
        step('fill', 'title', 'Plan'),
        step('click', 'submit'),
        step('click', 'remove1'),
        step('absent', 'row1'),
        step('click', 'restore'),
        step('contains', 'list', 'Plan')
      ]
    },
    {
      requirement: '空白のみのタスクを保存しません',
      steps: [step('fill', 'title', '   '), step('click', 'submit'), step('visible', 'warning'), step('absent', 'row1')]
    }
  ]
};

function update(s: State, e: Action) {
  const id = Number(e.key),
    item = s.items.find(row => row.id === id);
  s.warning = false;
  if (e.action === 'save') {
    const title = e.fields.title.trim();
    if (!title) {
      s.warning = true;
      return s;
    }
    const fields = {title, due: e.fields.due, priority: e.fields.priority};
    if (s.editing) Object.assign(s.items.find(row => row.id === s.editing)!, fields);
    else s.items.unshift({...fields, id: ++s.serial, done: false});
    s.editing = 0;
    s.filter = 'all';
    s.query = '';
    s.undo = null;
  }
  if (e.action === 'edit') s.editing = id;
  if (e.action === 'cancel') s.editing = 0;
  if (e.action === 'toggle' && item) item.done = !item.done;
  if (e.action === 'remove' && item) {
    s.undo = {index: s.items.indexOf(item), item};
    s.items.splice(s.undo.index, 1);
    if (s.editing === id) s.editing = 0;
  }
  if (e.action === 'restore' && s.undo) {
    s.items.splice(s.undo.index, 0, s.undo.item);
    s.undo = null;
  }
  if (e.action === 'filter') s.filter = e.key;
  if (e.action === 'query') s.query = e.value;
  return s;
}

function view(s: State, _now: number, esc: (value?: string) => string) {
  const t = (ja: string, en: string) => (s.lang === 'ja' ? ja : en);
  const edit = s.items.find(row => row.id === s.editing);
  const priorities = {high: t('高', 'High'), normal: t('中', 'Medium'), low: t('低', 'Low')};
  const total = s.items.length,
    done = s.items.filter(row => row.done).length;
  const pct = total ? Math.round((100 * done) / total) : 0;
  const filters = [
    ['all', t('すべて', 'All'), total],
    ['open', t('未完了', 'Open'), total - done],
    ['done', t('完了', 'Done'), done]
  ];
  const filtered = s.items.filter(
    row =>
      (s.filter === 'all' || row.done === (s.filter === 'done')) &&
      row.title.toLowerCase().includes(s.query.toLowerCase())
  );
  const paths = {
    edit: 'M4 20l5-1 12-12-4-4L5 15z M14 6l4 4',
    remove: 'M4 6h16M10 3h4M6 6l1 15h10l1-15M10 10v7M14 10v7',
    tick: 'M5 12l5 5L20 6',
    search: 'M17 10a7 7 0 1 1-14 0a7 7 0 1 1 14 0M15 15l6 6',
    plus: 'M12 4v16M4 12h16'
  };
  const icon = (
    name: keyof typeof paths
  ) => `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
  const row = (r: Item) => {
    const control = (
      action: string,
      label: string,
      glyph: string
    ) => `<button id="${action}${r.id}" data-action="${action}" data-key="${r.id}"
      aria-label="${label}" title="${label}">${glyph}</button>`;
    return `<li id="row${r.id}" class="${r.done ? 'complete' : ''}">
      ${control('toggle', r.done ? t('未完了に戻す', 'Reopen') : t('完了にする', 'Complete'), '<span class="box">' + (r.done ? icon('tick') : '') + '</span>')}
      <div class="task"><strong>${esc(r.title)}</strong><div><span class="tag ${r.priority}">${priorities[r.priority]}</span>
        ${r.due ? '<time>' + esc(r.due) + '</time>' : ''}</div></div>
      ${control('edit', t('編集', 'Edit'), icon('edit'))}${control('remove', t('削除', 'Delete'), icon('remove'))}</li>`;
  };
  return `<header><div class="bar"><div class="brand"><span>◒</span> Orbit</div>
    <nav aria-label="${t('表示言語', 'Language')}">
      <button id="ja" data-lang="ja" aria-pressed="${s.lang === 'ja'}">日本語</button>
      <button id="en" data-lang="en" aria-pressed="${s.lang === 'en'}">English</button>
    </nav></div></header>
    <main><div class="intro"><div><h1>${t('マイタスク', 'My tasks')}</h1>
      <p>${t('未完了', 'Open')} <b>${total - done}</b>　·　${t('完了', 'Done')} <b>${done}</b></p></div>
      <div class="progress"><svg viewBox="0 0 64 64" width="64" height="64" aria-hidden="true">
       <circle cx="32" cy="32" r="26" fill="none" stroke="#e1e5ec" stroke-width="6"/>
       <circle cx="32" cy="32" r="26" fill="none" stroke="#325bdc" stroke-width="6" stroke-dasharray="${pct * 1.634} 164"
        transform="rotate(-90 32 32)"/></svg><b>${pct}%</b></div></div>
    <form data-action="save"><label class="title">${t('タスク名', 'Task name')}
      <input id="title" name="title" maxlength="120" placeholder="${t('次にやることは？', 'What needs doing?')}" value="${esc(edit?.title)}"></label>
      <label>${t('期限', 'Due date')}<input type="date" name="due" id="due" value="${esc(edit?.due)}"></label>
      <label>${t('優先度', 'Priority')}<select name="priority" id="priority">${Object.entries(priorities)
        .map(
          ([key, name]) =>
            '<option value="' +
            key +
            '" ' +
            (key === (edit?.priority ?? 'normal') ? 'selected' : '') +
            '>' +
            name +
            '</option>'
        )
        .join('')}</select></label>
      <button type="submit" id="submit">${icon(edit ? 'tick' : 'plus')}${edit ? t('更新', 'Update') : t('追加', 'Add task')}</button>
      ${edit ? '<button data-action="cancel">' + t('取消', 'Cancel') + '</button>' : ''}
      ${s.warning ? '<p role="alert" id="warning">' + t('タスク名を入力してください。', 'Enter a task name.') + '</p>' : ''}</form>
    <div class="tools"><div class="filters">${filters
      .map(
        ([key, name, n]) =>
          `<button id="${key}" aria-pressed="${key === s.filter}" data-action="filter" data-key="${key}">${name} <small>${n}</small></button>`
      )
      .join('')}</div>
      <label class="search">${icon('search')}<input type="search" data-live id="query" data-action="query"
        aria-label="${t('タスク検索', 'Search tasks')}" placeholder="${t('タスク検索', 'Search tasks')}" value="${esc(s.query)}"></label></div>
    <ul id="list">${
      filtered.map(row).join('') ||
      '<li class="empty">' +
        (total
          ? t('条件に合うタスクはありません。', 'No matching tasks.')
          : t('上の欄から最初のタスクを追加できます。', 'Add your first task using the form above.')) +
        '</li>'
    }</ul>
    ${s.undo ? `<aside role="status">${t('削除しました。', 'Task deleted.')}<button id="restore" data-action="restore">${t('元に戻す', 'Undo')}</button></aside>` : ''}
    <footer>${t('データはこのブラウザに保存されます。', 'Your tasks are saved in this browser.')}</footer></main>`;
}

const css = `
*{box-sizing:border-box}
body{margin:0;background:#f6f7fb;color:#1d2843;font:16px/1.55 system-ui,sans-serif}
button,input,select{font:inherit;color:inherit;min-width:48px;min-height:48px;border-radius:10px}
button{cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;background:none;border:0;font-weight:600}
button:hover{background:#e5eafa}
:focus-visible{outline:3px solid #315add;outline-offset:3px}
header{background:white;border-bottom:1px solid #e7e9f1}
.bar,main{width:min(980px,92%);margin:auto}
.bar,nav,.brand,.intro,.tools,.filters,li,aside{display:flex;align-items:center}
.bar,.intro,.tools,aside{justify-content:space-between}
.bar{padding:15px 0}
.brand{gap:10px;font-weight:800;font-size:24px;letter-spacing:-1px}
.brand span{display:grid;place-items:center;background:#315add;color:#fff;border-radius:12px;width:40px;height:40px;transform:rotate(-24deg)}
nav{gap:2px;background:#f5f6fa;border-radius:12px;padding:3px}
nav button{padding:0 14px;color:#667087}
nav [aria-pressed=true]{background:#fff;color:#294ac2;box-shadow:0 2px 6px #17264a1a}
.intro{margin:50px 0 26px}h1{font-size:32px;letter-spacing:-1px;margin:0}
.intro p{margin:4px 0;color:#58657f}.intro b{color:#1d2843}
.progress{position:relative;display:grid;place-items:center}.progress b{position:absolute;font-size:14px}
form,ul,aside{background:white;border:1px solid #e1e5ec;border-radius:18px;box-shadow:0 3px 10px #14265a05}
form{display:flex;gap:12px;align-items:end;flex-wrap:wrap;padding:24px}
label{font-weight:600;font-size:14px;color:#566581;flex:1 1 115px;min-width:0}
label:has([type=date]){flex-basis:176px}.title{flex:3 1 210px}
input,select{display:block;width:100%;padding:0 12px;margin-top:6px;border:1px solid #ced5e3;background:white;color:#1d2843;font-weight:400;font-size:16px}
#submit{background:#315add;color:white;padding:0 22px}#submit:hover{background:#2548ba}
#warning{color:#bb3142;width:100%;margin:0}
.tools{gap:14px;margin:28px 0 14px;flex-wrap:wrap}
.filters{gap:4px}.filters button{color:#566581;padding:0 14px}.filters [aria-pressed=true]{color:#2347b8;background:#e5ebff}
small{font-weight:500;opacity:.85}
.search{display:flex;align-items:center;gap:6px;flex:0 1 220px;position:relative}
.search svg{position:absolute;left:12px}
.search input{margin:0;padding-left:38px}
ul{list-style:none;padding:0;margin:0}
li{gap:6px;padding:18px;color:#596882}
li+li{border-top:1px solid #eff1f6}
.task{flex:1;min-width:0;color:#1b2746;overflow-wrap:anywhere}
.task>div{display:flex;align-items:center;gap:10px;margin-top:5px}
time{font-size:14px;font-variant-numeric:tabular-nums;color:#65718a}
.box{width:24px;height:24px;border:2px solid #b5bfd3;border-radius:9px}
.complete .box{background:#315add;border-color:#315add;color:white;display:grid;place-items:center}
.complete strong{color:#778299;text-decoration:line-through}
.tag{border-radius:6px;padding:2px 9px;color:#2751b4;background:#edf2ff;font-size:13px;font-weight:600}
.high{background:#ffefeb;color:#a43b1c}.low{background:#e1f5ef;color:#17694f}
.empty{padding:60px 20px;justify-content:center;text-align:center}
aside{padding:8px 16px;margin-top:12px}aside button{color:#2548ba}
footer{text-align:center;font-size:13px;color:#64718b;padding:24px 2px}
@media(max-width:740px){
 .intro{margin:26px 0 18px}h1{font-size:27px}.brand{font-size:20px}.brand span{width:30px;height:30px}
 nav button{padding:0 8px}form{padding:16px;gap:10px}
 .title,#submit,.search{flex-basis:100%}.tools{margin-top:18px;gap:8px}
 .filters{width:100%;gap:2px}.filters button{padding:0 4px;flex:1;gap:4px;white-space:nowrap}
 li{padding:12px 4px;gap:2px}.task>div{gap:5px;flex-wrap:wrap}
}
`;

const content = `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Orbit</title><style>${css}</style>
<body><div id="orbit"></div><script>
${view}
${update}
const root=document.querySelector('#orbit');
const s=JSON.parse(localStorage.orbit||'${design.initial}');
s.lang=s.lang||'ja';
const esc=(v='')=>String(v).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
function render(){
  localStorage.orbit=JSON.stringify(s);
  document.documentElement.lang=s.lang;
  root.innerHTML=view(s,Date.now(),esc);
}
root.onsubmit=e=>{
  e.preventDefault();
  const fields=Object.fromEntries(new FormData(e.target));
  update(s,{action:'save',fields});
  render();
};
root.onclick=e=>{
 const button=e.target.closest('button[data-action],button[data-lang]');
 if(!button)return;
 e.preventDefault();
 if(button.dataset.lang)s.lang=button.dataset.lang;
 else update(s,button.dataset);
 render();
};
root.oninput=e=>{
 if(e.target.id!=='query')return;
 s.query=e.target.value;
 render();
 const query=document.getElementById('query');
 query.focus();
 query.setSelectionRange(query.value.length,query.value.length);
};
render();
</script></body></html>`;
export const bilingual = {
  T1: {
    title: design.title,
    extension: 'html',
    summary: design.summary,
    languages: design.languages,
    contract: design.actions.map(a => a.behavior).join(' '),
    requirements: design.criteria.map(c => c.requirement)
  },
  T2: {content},
  T3: {criteria: design.criteria},
  T4: {
    guide:
      'result.html をブラウザーで開きます。右上の「English」と「日本語」で表示を切り替えます。タスク名と必要に応じて期限・優先度を入力して追加します。左のチェックで完了にし、鉛筆で編集できます。削除直後は「元に戻す」を使えます。内容と言語はこのブラウザ内に保存されます。'
  }
};

// Simulate a first implementation that drops the due date on save.
// Inject the behavior independently of the formatting of update().
export async function providerWithMissingDueDate() {
  const {provider} = await fakeProvider(undefined, bilingual);
  const complete = provider.complete.bind(provider);
  let broken = true;
  provider.complete = async req => {
    const reply = await complete(req);
    if (req.task !== 'T2' || !broken) return reply;
    broken = false;
    return {
      ...reply,
      text: JSON.stringify({
        content: content.replace("update(s,{action:'save',fields})", "fields.due=''; update(s,{action:'save',fields})")
      })
    };
  };
  return provider;
}
