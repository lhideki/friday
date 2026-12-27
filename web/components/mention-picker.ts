import {addressQuestion, candidates, mentions, type Recipient} from '../../src/shared/mentions.ts';

// Keep a single recipient in the native selector. Completing a mention
// replaces just the token, including when it is inserted mid-question.
export function mentionPicker(
  input: HTMLTextAreaElement,
  list: HTMLElement,
  options: () => Recipient[],
  choose: (target: string) => void
) {
  let active: ReturnType<typeof mentions>[number] | undefined,
    items: Recipient[] = [],
    index = 0;
  function close() {
    list.hidden = true;
    list.replaceChildren();
    input.removeAttribute('aria-activedescendant');
    active = undefined;
  }
  function focus(i: number) {
    index = (i + items.length) % items.length;
    for (const [n, row] of [...list.children].entries()) row.ariaSelected = String(n === index);
    const item = list.children[index];
    input.setAttribute('aria-activedescendant', item.id);
    item.scrollIntoView({block: 'nearest'});
  }
  function pick(o: Recipient) {
    if (!active) return;
    input.setRangeText('', active.start, active.end, 'start');
    choose(o.target);
    close();
    input.focus();
  }
  function update(e: Event) {
    if ((e instanceof InputEvent && e.isComposing) || input.readOnly) return;
    close();
    const all = mentions(input.value);
    if (all.length !== 1) return;
    const token = all[0],
      cursor = input.selectionStart;
    if (cursor > token.end && token.name) {
      // A complete, unique address followed by a space also works on paste.
      let address;
      try {
        address = addressQuestion(input.value, options());
      } catch {
        return;
      }
      input.value = address.question;
      choose(address.target);
      return;
    }
    if (cursor <= token.start || cursor > token.end) return;
    items = candidates(options(), token.name);
    if (!items.length) return;
    active = token;
    for (const [i, o] of items.entries()) {
      const row = document.createElement('div');
      row.id = 'mention-' + i;
      row.role = 'option';
      row.textContent = '@' + o.handle + '　' + o.label;
      row.onmousedown = event => event.preventDefault();
      row.onclick = () => pick(o);
      list.append(row);
    }
    list.hidden = false;
    focus(0);
  }
  input.addEventListener('input', update);
  input.addEventListener('click', update);
  input.addEventListener('blur', close);
  input.addEventListener('keydown', e => {
    if (!active || e.isComposing || !['ArrowDown', 'ArrowUp', 'Enter', 'Escape'].includes(e.key)) return;
    e.preventDefault();
    if (e.key === 'Escape') close();
    else if (e.key === 'Enter') pick(items[index]);
    else focus(index + (e.key === 'ArrowDown' ? 1 : -1));
  });
  return close;
}
