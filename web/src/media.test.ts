import { describe, expect, it } from 'vitest';
import { CAMERA_PUBLISH, SHARE_PUBLISH, shareCapture, shareDegradation } from './media';

describe('screen share settings', () => {
  it('keeps text sharp and motion smooth', () => {
    expect(shareCapture('text').contentHint).toBe('text');
    expect(shareDegradation('text')).toBe('maintain-resolution');
    expect(shareCapture('motion').contentHint).toBe('motion');
    expect(shareDegradation('motion')).toBe('maintain-framerate');
    expect(shareCapture('text').resolution?.frameRate).toBeLessThan(shareCapture('motion').resolution!.frameRate!);
  });

  it('keeps shared audio unprocessed, stereo and continuous', () => {
    expect(shareCapture('text').audio).toEqual({ echoCancellation: false, noiseSuppression: false, autoGainControl: false });
    expect(SHARE_PUBLISH.forceStereo).toBe(true);
    expect(SHARE_PUBLISH.dtx).toBe(false);
    expect(SHARE_PUBLISH.red).toBe(false);
    expect(SHARE_PUBLISH.audioPreset?.maxBitrate).toBeGreaterThanOrEqual(64_000);
  });
});

describe('camera settings', () => {
  it('publishes three layers', () => {
    expect(CAMERA_PUBLISH.simulcast).toBe(true);
    expect(CAMERA_PUBLISH.videoSimulcastLayers).toHaveLength(2);
  });
});
