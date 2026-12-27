import {memberLabel, roleLabel, roleName, type MemberIdentity} from './roles.ts';

export interface Recipient {
  target: string;
  handle: string;
  label: string;
  aliases: string[];
}

const key = (text: string) => text.normalize('NFKC').toLowerCase();

// The browser suggests names, but the server resolves them again against
// the roster at the selected checkpoint. Instance IDs are the stable handles.
export function recipients(
  members: (MemberIdentity & {active?: boolean})[],
  officers: Record<string, unknown[]> = {}
): Recipient[] {
  const recorded = ['Router', 'Verifier'].filter(role => officers[role]?.length);
  return [
    {target: 'fleet', handle: 'fleet', label: 'フリート全体', aliases: ['全体', 'フリート']},
    ...['Reporter', 'Manager', 'Observer', ...recorded].map(role => ({
      target: role,
      handle: role,
      label: roleLabel(role),
      aliases: [roleName(role)]
    })),
    ...members.map(m => ({
      target: 'agent:' + m.id,
      handle: m.id,
      label: memberLabel(m, false) + (m.active ? '' : '(以前の版)'),
      aliases: m.active ? [m.role, roleName(m.role), m.behavior].filter((s): s is string => !!s) : []
    }))
  ];
}

// Treat an address as a separate word. Leave email, URLs and the rest of
// the question intact. Keep offsets in UTF-16 for textarea selections.
export function mentions(value: string) {
  return [...value.matchAll(/(?:^|[\s、，。])([@＠]([^\s、，。！？?!,:：]*))/gu)].map(m => {
    const end = m.index + m[0].length;
    return {start: end - m[1].length, end, name: m[2]};
  });
}

export function candidates(options: Recipient[], name: string) {
  const term = key(name);
  return options.filter(
    o =>
      key(o.handle).startsWith(term) ||
      o.aliases.some(alias => key(alias).includes(term)) ||
      key(o.label).includes(term)
  );
}

export function addressQuestion(value: string, options: Recipient[], target = 'fleet') {
  const matches = mentions(value);
  if (matches.length > 1) throw Error('質問先は1つだけ指定してください。全体への質問には @fleet を使えます。');
  if (!matches.length) return {target, question: value.trim()};
  const {start, end, name} = matches[0];
  const match = options.find(o => key(o.handle) === key(name));
  const aliases = match ? [match] : options.filter(o => o.aliases.some(alias => key(alias) === key(name)));
  if (aliases.length > 1) throw Error('同じ役割の個体が複数います。候補から質問先を1つ選んでください。');
  if (!aliases.length) throw Error('この時点の質問先を @ の候補から選んでください。');
  const question = (value.slice(0, start) + value.slice(end).replace(/^[、，,:：]?\s*/u, '')).trim();
  return {target: aliases[0].target, question};
}
