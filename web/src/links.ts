/** A piece of text, and where it leads when it is a web address. */
export interface TextPart {
  text: string;
  href?: string;
}

const ADDRESS = /\bhttps?:\/\/[^\s<>"]+/gi;

/** Splits text at its http and https addresses. The parts joined give the text back. */
export function splitLinks(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let end = 0;
  for (const match of text.matchAll(ADDRESS)) {
    const address = withoutTrailingPunctuation(match[0]);
    if (!URL.canParse(address)) continue;
    if (match.index > end) parts.push({ text: text.slice(end, match.index) });
    parts.push({ text: address, href: address });
    end = match.index + address.length;
  }
  if (end < text.length) parts.push({ text: text.slice(end) });
  return parts;
}

/** Drops what ends the sentence, not the address. A bracket stays when the address opened it. */
function withoutTrailingPunctuation(address: string): string {
  let end = address.length;
  for (; end > 0; end--) {
    const last = address.charAt(end - 1);
    if (/[.,;:!?'*]/.test(last)) continue;
    if (last === ')' && !balanced(address.slice(0, end), '(', ')')) continue;
    if (last === ']' && !balanced(address.slice(0, end), '[', ']')) continue;
    break;
  }
  return address.slice(0, end);
}

function balanced(text: string, open: string, close: string): boolean {
  return text.split(open).length >= text.split(close).length;
}
