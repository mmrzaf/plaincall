import { describe, expect, it } from 'vitest';
import { CAMERA_PUBLISH, shareCapture, sharePublish } from './media';

describe('screen share settings', () => {
  it('keeps text sharp in one layer and motion smooth in several', () => {
    expect(shareCapture('text').contentHint).toBe('text');
    expect(sharePublish('text')).toMatchObject({ simulcast: false, degradationPreference: 'maintain-resolution' });
    expect(shareCapture('motion').contentHint).toBe('motion');
    expect(sharePublish('motion')).toMatchObject({ simulcast: true, degradationPreference: 'maintain-framerate' });
    expect(shareCapture('text').resolution?.frameRate).toBeLessThan(shareCapture('motion').resolution!.frameRate!);
  });

  it('keeps shared audio unprocessed, stereo and continuous', () => {
    expect(shareCapture('text').audio).toEqual({ echoCancellation: false, noiseSuppression: false, autoGainControl: false });
    const publish = sharePublish('text');
    expect(publish.forceStereo).toBe(true);
    expect(publish.dtx).toBe(false);
    expect(publish.red).toBe(false);
    expect(publish.audioPreset?.maxBitrate).toBeGreaterThanOrEqual(64_000);
  });
});

describe('camera settings', () => {
  it('publishes three layers', () => {
    expect(CAMERA_PUBLISH.simulcast).toBe(true);
    expect(CAMERA_PUBLISH.videoSimulcastLayers).toHaveLength(2);
  });
});
