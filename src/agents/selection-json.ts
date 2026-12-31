// Compare decimal value, allowing equivalent exponent notation and trailing
// zeroes. A rounded number must not turn an out-of-range input into a valid one.
function decimal(text: string) {
  const [part, power = '0'] = text.toLowerCase().split('e');
  const [integer, fraction = ''] = part.replace(/^-/u, '').split('.');
  const digits = (integer + fraction).replace(/^0+/u, '');
  if (!digits) return '0';
  const significant = digits.replace(/0+$/u, '');
  return (
    (part.startsWith('-') ? '-' : '') +
    significant +
    'e' +
    (Number(power) - fraction.length + digits.length - significant.length)
  );
}

// Callers bound the original text and decide how to handle invalid syntax.
// The reviver only sees surviving object members. Compare their count to
// the original keys, skipping quoted values, including embedded JSON.
export function parseSelection(text: string): unknown {
  let exact = true;
  let retained = 0;
  const parsed: unknown = JSON.parse(text, (_key, value: unknown, context?: {source?: string}) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) retained += Object.keys(value).length;
    if (
      typeof value === 'number' &&
      (!context?.source || !Number.isFinite(value) || decimal(context.source) !== decimal(JSON.stringify(value)))
    )
      exact = false;
    return value;
  });
  if (!exact) return;
  let original = 0;
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?/gu)) if (token[0].endsWith(':')) original++;
  return original === retained ? parsed : undefined;
}
