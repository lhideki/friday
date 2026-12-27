// Node 24 implements RegExp.escape. TypeScript 5.9 does not include this ES2025 method.
interface RegExpConstructor {
  escape(text: string): string;
}

// The JSON source-text API preserves decimal values beyond the safe integer range.
interface JSON {
  parse(
    text: string,
    reviver: (this: unknown, key: string, value: unknown, context: {source?: string}) => unknown
  ): unknown;
  rawJSON(text: string): object;
  isRawJSON(value: unknown): boolean;
}
