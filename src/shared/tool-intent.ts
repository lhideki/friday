// An instruction to engage a role is different from a question about it.
export type ToolIntent = 'request' | 'consider' | 'disable';
export function toolIntent(message: string): ToolIntent | undefined {
  const input = message.normalize('NFKC').toLowerCase();
  let intent: ToolIntent | undefined;
  for (const part of input.split(/[。!！\n]/)) {
    if (!/\btool[ _-]*maker\b|ツール(?:作成担当|メーカー)/i.test(part) || /[?？]|ですか\s*$|ますか\s*$/.test(part))
      continue;
    if (
      /不要|禁止|使わな|使いません|見送|除外|参加させな|参加しな|依頼しな|利用しな|なしで|呼ばな|追加しな|使うな|(?:do not|don't|without|disable|exclude)\b/.test(
        part
      )
    )
      intent = 'disable';
    else if (/検討|必要なら|必要に応じ|要否|適切なら|判断|考えて|consider|if (?:necessary|needed)/.test(part))
      intent = 'consider';
    else if (
      /参加|追加|招集|合流|投入|依頼|作成して|作って|呼ん|導入|入れて|使って|使い|利用|活用|加えて|起動|組み込|任せ|\b(?:add|use|ask|include|involve|invite|engage|bring in)\b/.test(
        part
      )
    )
      intent = 'request';
  }
  return intent;
}
