// These builders produce strict JSON schemas for provider requests.
// Both readers and prompts use the same property and choice definitions.
export type Fields = Record<string, Rule>;
export type Rule =
  | {type: 'string'; enum?: string[]; minLength?: number; maxLength?: number; pattern?: string}
  | {type: 'array'; items: Rule; minItems?: number; maxItems?: number}
  | {type: 'object'; properties: Fields; required: string[]; additionalProperties: false};

export const text = {type: 'string'} as const;
export const boundedText = (maxLength: number, minLength = 1) => ({...text, minLength, maxLength});
export const choice = (...values: string[]) => ({type: 'string' as const, enum: values});
export const list = (items: Rule) => ({type: 'array' as const, items});
export const boundedList = (items: Rule, maxItems: number, minItems = 1) => ({...list(items), minItems, maxItems});

// Only locally authored messages may be forwarded to a retry or displayed
// in an event. Never interpolate raw model output or parser error messages.
export class ResponseProblem extends Error {}
export function record<T extends Fields>(properties: T) {
  return {type: 'object' as const, properties, required: Object.keys(properties), additionalProperties: false as const};
}
