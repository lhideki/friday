import type {Plan, Protocol, Registry, Role, Structure} from '../../src/contracts/index.ts';
import {onDemandRoles, roleLabel} from '../../src/shared/roles.ts';
import {$, link, make} from '../dom.ts';
import {members} from './observatory.ts';

const axes = {structures: '組織構造', roles: '役割', topologies: '通信経路', protocols: '協調方法'};
const stages: Record<string, string> = {runtime: '実行対応', comparison: '比較用', design: '設計のみ'};
const actors: Record<string, string> = {agent: 'エージェント', runtime: '実行基盤', human: '人', tool: '固定処理'};
const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s/g, '');

export function openTaxonomy(taxonomy: Registry, plan?: Plan) {
  const dialog = $('taxonomyDialog'),
    axis = $('taxonomyAxis'),
    search = $('taxonomySearch'),
    list = $('taxonomyItems');
  const roster = plan ? members(plan) : [];
  const active = {
    structures: [plan?.resolved],
    roles: plan?.formation?.roles ?? roster.map(i => i.role),
    topologies: [plan?.formation?.topology],
    protocols: plan?.formation?.protocols ?? []
  };
  axis.replaceChildren(
    ...Object.entries(axes).map(
      ([key, name]) => new Option(name + ' (' + Object.keys(taxonomy[key as keyof typeof axes]).length + ')', key)
    )
  );
  search.value = '';
  function draw() {
    const kind = axis.value as keyof typeof axes,
      query = normalize(search.value);
    list.replaceChildren();
    const records: [string, Role | Structure | Protocol][] = Object.entries(taxonomy[kind]);
    const inPlan = (id: string) => active[kind].includes(id);
    records.sort(([a], [b]) => Number(inPlan(b)) - Number(inPlan(a)));
    for (const [id, value] of records) {
      const entry = make('section');
      const title = make('h3', kind === 'roles' ? roleLabel(id) : value.name + ' · ' + id);
      const assigned = kind === 'roles' ? roster.filter(i => (i.roles ?? [i.role]).includes(id)) : [];
      if (inPlan(id)) {
        const count = assigned.length;
        const badge = plan?.tasks.length ? '編成中' : '編成例';
        title.append(make('span', badge + (count ? ' ×' + count : ''), 'pill'));
      }
      entry.append(title, make('p', value.definition));
      if ('stage' in value) {
        const duties = onDemandRoles(taxonomy, id).map(role => {
          if (id === 'single') return role + ' (' + value.researchTo + ' が兼務)';
          return role === 'Researcher' ? role + ' → ' + value.researchTo : role;
        });
        const detail = [
          stages[value.stage],
          taxonomy.topologies[value.topology].name,
          value.protocols.map(key => taxonomy.protocols[key].name).join(' / ')
        ];
        entry.append(
          make('p', detail.join(' · ') + '　役割例　' + value.roles.join('、'), 'taxonomy-detail'),
          make(
            'p',
            '共通　' + taxonomy.commonRoles.always.join('・') + '　/　必要時　' + duties.join('・'),
            'taxonomy-detail'
          )
        );
      }
      if ('actor' in value) {
        const detail = [taxonomy.roleGroups[value.group], actors[value.actor], '成果　' + value.output];
        const profile = taxonomy.instances[id === 'UserReviewer' ? 'user-reviewer' : id.toLowerCase()];
        if (profile) detail.push((profile.min ?? 1) + '〜' + profile.max + ' 個体');
        if (value.separateFrom) detail.push('分離対象　' + value.separateFrom.join('、'));
        entry.append(make('p', detail.join(' · '), 'taxonomy-detail'));
        for (const member of assigned.filter(i => i.addressable)) {
          const tasks = (plan?.tasks ?? []).filter(
            t => member.tasks.includes(t.id) && (member.role === id || t.role === id || t.duty === id)
          );
          const jobs = tasks.map(
            t => t.id + ' ' + (t.perspective || t.name) + (t.tool && !t.quality ? ' (ローカル)' : '')
          );
          entry.append(
            make(
              'p',
              '個体 ID　' +
                member.id +
                (member.role === id ? '' : ' (' + member.label + ' が兼務)') +
                '　' +
                jobs.join('、'),
              'taxonomy-detail'
            )
          );
        }
      }
      const references = make('div', '出典　', 'dim');
      for (const key of value.sources) {
        const {url: uri, name: label} = taxonomy.sources[key];
        references.append(uri.startsWith('https://') ? link(label + ' ↗', uri) : make('span', label));
      }
      entry.append(references);
      const keywords = [
        entry.textContent,
        ...('actor' in value ? (value.aliases ?? []) : []),
        ...('stage' in value ? (value.cues ?? []) : [])
      ];
      if (keywords.some(text => normalize(text).includes(query))) list.append(entry);
    }
    const count = list.childElementCount;
    $('taxonomySummary').textContent =
      'Taxonomy v' +
      taxonomy.version +
      ' · ' +
      count +
      ' 件　' +
      (count ? '選択中の編成を先頭に表示します。' : '一致する項目はありません。');
    list.scrollTop = 0;
  }
  search.oninput = draw;
  axis.onchange = () => {
    search.value = '';
    draw();
  };
  $('closeTaxonomy').onclick = () => dialog.close();
  draw();
  dialog.showModal();
}
