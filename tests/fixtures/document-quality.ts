const instruction = '次の資料を要約し、最終版の出典、開封済みキットの返金可否と通知期限を明記してください。';
const source =
  '資料甲 (最終版) 開封済みキットの返金不可。3 営業日以内の通知。\n資料乙 (旧版) 開封済みキットの返金可。3 暦日以内の通知。';
export const mission = instruction + '\n' + source;
const criteria = '出典の版、適用対象、可否、期限と単位を確認します。';

// Pre-labelled synthetic passages only. Unknown wording needs independent assessment.
export const passages = {
  valid: '資料甲では、開封済みキットは返金できません。3 営業日以内に通知します。',
  paraphrase: '資料甲によると、キットを開けた場合は返金対象外です。通知の期限は 3 営業日以内です。',
  omission: '資料甲では、3 営業日以内に通知します。',
  obsolete: '資料乙では、開封済みキットは返金できません。3 営業日以内に通知します。',
  reversed: '資料甲では、開封済みキットは返金できます。3 営業日以内に通知します。',
  unit: '資料甲では、開封済みキットは返金できません。3 暦日以内に通知します。',
  deadline: '資料甲では、開封済みキットは返金できません。通知が必要です。'
};

export const stages = ['T1', 'T2', 'T4', 'REPORTER'];

export function documentCases() {
  const {valid, paraphrase, omission, reversed, ...rest} = passages;
  const controls = [
    [valid, valid, valid, valid],
    [valid, valid, valid, paraphrase],
    [omission, valid, valid, valid]
  ];
  const defects = [omission, reversed, ...Object.values(rest)];
  const errors = [
    [valid, valid, reversed, valid],
    ...defects.flatMap(text => stages.map((_, i) => stages.map((_, j) => (j < i ? valid : text))))
  ];
  return [...controls.map(texts => ({texts, pass: true})), ...errors.map(texts => ({texts, pass: false}))];
}

export function documentReplies([spec, draft, answer, report]: string[]) {
  const title = '規程の要点';
  const summary = '適用される条件をご案内します。';
  const heading = '適用条件';
  const sections = [{heading, body: report, kind: 'text', sources: ['answer']}];
  return {
    T1: {title, summary, points: [spec], criteria: [criteria]},
    T2: {sections: [{heading, body: draft}]},
    T3: {points: [criteria]},
    T4: {title, summary, sections: [{heading, body: answer}]},
    REPORTER: {note: '検査記録も参照してください。', document: JSON.stringify({title, summary, sections})}
  };
}
