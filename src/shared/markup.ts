export const escapeMarkdown = (value: unknown) =>
  String(value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/[\\\x60*_[\]<>|~#!]/g, '\\$&')
    .replace(/^(\d+)\./, '$1\\.')
    .replace(/^([-+]) /, '\\$1 ');

const entities: Record<string, string> = {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'};
export const escapeMarkup = (value: unknown) => String(value).replace(/[&<>"']/g, c => entities[c]);
