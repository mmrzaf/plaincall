import { describe, expect, it } from 'vitest';
import { MAX_CHAT_LENGTH, MAX_ENCODED_CHAT, SendLimiter, cleanChatText, continues, decodeChat, encodeChat, type ChatMessage } from './chat';

describe('chat text', () => {
  it('trims and tidies what people type', () => {
    expect(cleanChatText('  hello   there  ')).toBe('hello there');
    expect(cleanChatText('a\r\nb')).toBe('a\nb');
    expect(cleanChatText('a\n\n\n\nb')).toBe('a\n\nb');
    expect(cleanChatText('   \n  ')).toBeNull();
    expect(cleanChatText('')).toBeNull();
  });

  it('cuts long messages', () => {
    expect(cleanChatText('x'.repeat(MAX_CHAT_LENGTH + 50))).toHaveLength(MAX_CHAT_LENGTH);
  });

  it('round-trips text, including other scripts and emoji', () => {
    for (const text of ['hi', 'سلام دنیا', '山田さん', 'ok 👍']) {
      expect(decodeChat(encodeChat(text))).toBe(text);
    }
  });

  it('ignores anything that is not a chat message', () => {
    expect(decodeChat('not json')).toBeNull();
    expect(decodeChat('null')).toBeNull();
    expect(decodeChat('[]')).toBeNull();
    expect(decodeChat('{"text":42}')).toBeNull();
    expect(decodeChat('{"text":"   "}')).toBeNull();
    expect(decodeChat('{"other":"x"}')).toBeNull();
  });

  it('fits the longest message once encoded', () => {
    expect(encodeChat('\u001f'.repeat(MAX_CHAT_LENGTH)).length).toBeLessThanOrEqual(MAX_ENCODED_CHAT);
  });

  it('does not treat markup as anything but text', () => {
    expect(decodeChat(encodeChat('<img src=x onerror=alert(1)>'))).toBe('<img src=x onerror=alert(1)>');
  });
});

describe('send limit', () => {
  it('allows a burst, then waits for the window to pass', () => {
    let now = 0;
    const limiter = new SendLimiter(() => now, 3, 1000);
    expect([limiter.allow(), limiter.allow(), limiter.allow(), limiter.allow()]).toEqual([true, true, true, false]);
    now = 999;
    expect(limiter.allow()).toBe(false);
    now = 1000;
    expect(limiter.allow()).toBe(true);
  });
});

describe('continues', () => {
  const at = (minute: number, from = 'p_gus'): ChatMessage => ({ id: minute, from, name: 'Gus', text: 'x', at: new Date(2026, 0, 1, 9, minute), mine: false });

  it('groups messages from one person until five minutes pass', () => {
    expect(continues(undefined, at(0))).toBe(false);
    expect(continues(at(0), at(4))).toBe(true);
    expect(continues(at(0), at(5))).toBe(false);
    expect(continues(at(0, 'p_ada'), at(1))).toBe(false);
  });
});
