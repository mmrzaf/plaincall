import { describe, expect, it } from 'vitest';
import { Hands, decodeHand, encodeHand } from './hands';

const gus = { identity: 'p_gus', host: false };
const hal = { identity: 'p_hal', host: true };

describe('Hands', () => {
  it('raises and lowers your own hand', () => {
    const hands = new Hands();
    expect(hands.apply({ raised: true }, gus)).toBe('p_gus');
    expect(hands.has('p_gus')).toBe(true);
    expect(hands.apply({ raised: true }, gus)).toBeUndefined();
    expect(hands.apply({ raised: false }, gus)).toBe('p_gus');
    expect(hands.has('p_gus')).toBe(false);
  });

  it('lets only a host lower someone else, and nobody raise for them', () => {
    const hands = new Hands();
    hands.apply({ raised: true }, gus);
    expect(hands.apply({ raised: false, identity: 'p_gus' }, { identity: 'p_ada', host: false })).toBeUndefined();
    expect(hands.apply({ raised: true, identity: 'p_ada' }, hal)).toBeUndefined();
    expect(hands.has('p_ada')).toBe(false);
    expect(hands.apply({ raised: false, identity: 'p_gus' }, hal)).toBe('p_gus');
    expect(hands.has('p_gus')).toBe(false);
  });

  it('lists hands in the order they went up and forgets people who left', () => {
    const hands = new Hands();
    hands.apply({ raised: true }, { identity: 'b', host: false }, 2);
    hands.apply({ raised: true }, { identity: 'a', host: false }, 1);
    hands.apply({ raised: true }, { identity: 'c', host: false }, 3);
    expect(hands.order()).toEqual(['a', 'b', 'c']);
    hands.keepOnly(new Set(['a', 'c']));
    expect(hands.order()).toEqual(['a', 'c']);
  });
});

describe('hand messages', () => {
  it('round-trip and refuse junk', () => {
    expect(decodeHand(encodeHand({ raised: true }))).toEqual({ raised: true });
    expect(decodeHand(encodeHand({ raised: false, identity: 'p_gus' }))).toEqual({ raised: false, identity: 'p_gus' });
    expect(decodeHand(new TextEncoder().encode('{"raised":"yes"}'))).toBeNull();
    expect(decodeHand(new TextEncoder().encode('{"raised":true,"identity":7}'))).toBeNull();
    expect(decodeHand(new TextEncoder().encode('nope'))).toBeNull();
  });
});
