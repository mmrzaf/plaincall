import { describe, expect, it } from 'vitest';
import { shortcutFor, type KeyPress } from './shortcuts';

const press = (key: string, extra: Partial<KeyPress> = {}): KeyPress => ({
  key,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  repeat: false,
  target: { tagName: 'BODY' },
  ...extra,
});

describe('shortcutFor', () => {
  it('maps the call keys, in either case', () => {
    expect(shortcutFor(press('m'))).toBe('microphone');
    expect(shortcutFor(press('M'))).toBe('microphone');
    expect(shortcutFor(press('v'))).toBe('camera');
    expect(shortcutFor(press('h'))).toBe('hand');
    expect(shortcutFor(press('c'))).toBe('chat');
    expect(shortcutFor(press('p'))).toBe('people');
    expect(shortcutFor(press('?'))).toBe('help');
    expect(shortcutFor(press(' '))).toBe('talk');
    expect(shortcutFor(press('x'))).toBeUndefined();
  });

  it('leaves typing, browser shortcuts and held keys alone', () => {
    expect(shortcutFor(press('m', { target: { tagName: 'TEXTAREA' } }))).toBeUndefined();
    expect(shortcutFor(press('m', { target: { tagName: 'INPUT', type: 'text' } }))).toBeUndefined();
    expect(shortcutFor(press('m', { target: { tagName: 'DIV', isContentEditable: true } }))).toBeUndefined();
    expect(shortcutFor(press('c', { ctrlKey: true }))).toBeUndefined();
    expect(shortcutFor(press('v', { metaKey: true }))).toBeUndefined();
    expect(shortcutFor(press('m', { repeat: true }))).toBeUndefined();
  });

  it('lets Space press a focused button instead of talking', () => {
    expect(shortcutFor(press(' ', { target: { tagName: 'BUTTON' } }))).toBeUndefined();
    expect(shortcutFor(press(' ', { target: { tagName: 'INPUT', type: 'checkbox' } }))).toBeUndefined();
    expect(shortcutFor(press('m', { target: { tagName: 'INPUT', type: 'checkbox' } }))).toBe('microphone');
    expect(shortcutFor(press('m', { target: { tagName: 'BUTTON' } }))).toBe('microphone');
  });
});
