export const estimateReply = {
  strategy: 'matrix',
  difficulty: 'standard',
  workMinutes: 25,
  timeReason: '統合と検証の時間を含めます。',
  repairPercent: 150,
  reason: '画面と保存を分担し統合します。',
  budgetReason: '統合時の調整を見込みます。'
};
export const replies: Record<string, object> = {
  ESTIMATE: {...estimateReply, repairPercent: 100},
  T1: {title: '説明会', summary: '参加案内です。', points: ['予約制です。'], criteria: ['予約方法の記載']},
  T2: {sections: [{heading: '参加方法', body: '事前にお電話でご予約ください。'}]},
  T3: {points: ['申込方法を明記します。']},
  T4: {
    title: '説明会',
    summary: '参加のご案内です。',
    sections: [{heading: '参加方法', body: '事前にお電話でご予約ください。'}]
  },
  VERIFIER: {note: '申し込み手順を確認しました。'},
  OBSERVER: {priority: 'default', note: '予約方法が明記されています。'},
  REPORTER: {note: '参加方法をまとめました。', document: ''}
};
