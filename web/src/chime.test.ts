import { describe, expect, it } from 'vitest';
import { chimeWav } from './chime';

describe('chimeWav', () => {
  it('is a mono 16-bit WAV of about half a second, never clipping', async () => {
    const bytes = new DataView(await chimeWav(8000).arrayBuffer());
    const text = (offset: number): string => String.fromCharCode(...new Uint8Array(bytes.buffer, offset, 4));
    expect(text(0)).toBe('RIFF');
    expect(text(8)).toBe('WAVE');
    expect(bytes.getUint16(22, true)).toBe(1);
    expect(bytes.getUint32(24, true)).toBe(8000);
    const samples = bytes.getUint32(40, true) / 2;
    expect(samples).toBe(4000);
    let peak = 0;
    for (let i = 0; i < samples; i++) peak = Math.max(peak, Math.abs(bytes.getInt16(44 + i * 2, true)));
    expect(peak).toBeGreaterThan(0x7fff * 0.2);
    expect(peak).toBeLessThan(0x7fff * 0.4);
  });
});
