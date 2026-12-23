import { describe, expect, it } from 'vitest';
import { splitLinks } from './links';

const links = (text: string): (string | undefined)[] => splitLinks(text).flatMap((part) => (part.href ? [part.href] : []));

describe('splitLinks', () => {
  it('finds web addresses and keeps the text whole', () => {
    const text = 'See https://example.com/a?b=1#c and http://example.org.\nThanks';
    expect(links(text)).toEqual(['https://example.com/a?b=1#c', 'http://example.org']);
    expect(splitLinks(text).map((part) => part.text).join('')).toBe(text);
  });

  it('leaves out the punctuation around an address', () => {
    expect(links('(https://example.com/a), "https://example.com/b"!')).toEqual(['https://example.com/a', 'https://example.com/b']);
    expect(links('https://example.com/wiki/Call_(disambiguation).')).toEqual(['https://example.com/wiki/Call_(disambiguation)']);
  });

  it('links nothing but http and https', () => {
    for (const text of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/hosts', 'example.com', 'https://', 'xhttps://example.com']) {
      expect(links(text)).toEqual([]);
      expect(splitLinks(text)).toEqual([{ text }]);
    }
  });
});
