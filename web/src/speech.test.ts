import { describe, expect, it } from 'vitest';
import { SpeechDetector, levelOf } from './speech';

const TALK = -25;
const QUIET = -70;

/** Feeds levels 100 ms apart, starting at `from`, and returns the times it hinted. */
function feed(detector: SpeechDetector, levels: number[], from = 0): number[] {
  const hints: number[] = [];
  levels.forEach((level, i) => {
    const now = from + i * 100;
    if (detector.sample(level, now)) hints.push(now);
  });
  return hints;
}

describe('SpeechDetector', () => {
  it('hints once someone keeps talking', () => {
    expect(feed(new SpeechDetector(), Array(10).fill(TALK))).toEqual([500]);
  });

  it('ignores a short noise and a quiet room', () => {
    const detector = new SpeechDetector();
    expect(feed(detector, [TALK, TALK, TALK, ...Array(17).fill(QUIET)])).toEqual([]);
    expect(feed(detector, Array(30).fill(QUIET), 2000)).toEqual([]);
  });

  it('waits before hinting again', () => {
    const detector = new SpeechDetector();
    expect(feed(detector, Array(50).fill(TALK))).toEqual([500]);
    expect(feed(detector, Array(10).fill(TALK), 31_000)).toEqual([31_500]);
  });
});

describe('levelOf', () => {
  it('reads a full-scale square wave as 0 dBFS and halves as -6', () => {
    expect(levelOf(new Float32Array([1, -1, 1, -1]))).toBeCloseTo(0);
    expect(levelOf(new Float32Array([0.5, -0.5]))).toBeCloseTo(-6.02, 1);
  });

  it('reads silence as very quiet, not as an error', () => {
    expect(levelOf(new Float32Array(8))).toBe(-120);
  });
});
