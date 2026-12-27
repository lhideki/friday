// Test responses only. The generic file workflow has no sample output.
export const counter = {
  T1: {
    title: '記録計',
    summary: 'ボタンで来場者数を記録します。',
    extension: 'html',
    languages: ['ja'],
    contract: 'count で total を1増やし、再読込時も保持します。',
    requirements: ['来場者数を保存します']
  },
  T2: {
    content:
      '<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>記録計</title><style>main{margin:1rem}button{font-size:14px;min-height:34px;min-width:60px;padding:2px}</style><main><h1>来場者数</h1><output id="total"></output><button id="count">記録</button></main><script>const el=document.getElementById("total");let n=Number(localStorage.n||0);el.textContent=n;document.getElementById("count").onclick=()=>{localStorage.n=++n;el.textContent=n}</script></html>'
  },
  T3: {
    criteria: [
      {
        requirement: '来場者数を保存します',
        steps: [
          {op: 'click', id: 'count', value: ''},
          {op: 'reload', id: '', value: ''},
          {op: 'contains', id: 'total', value: '1'}
        ]
      }
    ]
  },
  T4: {guide: '「記録」を押すと数字が増えます。'}
};

export const styleEdit = (css: string) => ({edits: [{before: '</style>', after: css + '</style>'}]});
export const adjustment = styleEdit(
  'button{min-height:48px;min-width:48px;font-size:16px}button:focus-visible{outline:3px solid navy}'
);
export const adjusted = (html: string) => html.replace('</style>', adjustment.edits[0].after);
