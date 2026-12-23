import type { LocalAudioTrack } from 'livekit-client';

/** How often a muted microphone is listened to. */
const SAMPLE_MS = 100;

/**
 * Tells sustained speech from a cough or a door: enough loud samples within a
 * short window. After a hint it stays quiet for a while, so a muted listener
 * who talks to someone in the room is not nagged.
 *
 * Levels are in dBFS. Speech close to a microphone reads around -30 to -20
 * after the browser's gain control; a quiet room reads below -60 after noise
 * suppression.
 */
export class SpeechDetector {
  private loud: number[] = [];
  private lastHint = -Infinity;

  constructor(
    private readonly threshold = -45,
    private readonly windowMs = 1500,
    private readonly needed = 6,
    private readonly gapMs = 30_000,
  ) {}

  /** Takes one level reading. Returns true when it is time to hint. */
  sample(level: number, now: number): boolean {
    if (level >= this.threshold) this.loud.push(now);
    this.loud = this.loud.filter((at) => now - at <= this.windowMs);
    if (this.loud.length < this.needed || now - this.lastHint < this.gapMs) return false;
    this.lastHint = now;
    this.loud = [];
    return true;
  }
}

/** The level of a block of samples, in dBFS. */
export function levelOf(samples: Float32Array): number {
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return 10 * Math.log10(sum / samples.length || 1e-12);
}

/**
 * Listens to a muted microphone and calls onSpeech when its owner seems to be
 * talking. Muting silences the track itself, so this listens to an unmuted
 * copy, which goes nowhere but the level meter. Returns a function that stops
 * listening and releases the copy.
 */
function watchMutedSpeech(track: LocalAudioTrack, onSpeech: () => void): () => void {
  const copy = track.mediaStreamTrack.clone();
  copy.enabled = true;
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  analyser.fftSize = 1024;
  context.createMediaStreamSource(new MediaStream([copy])).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  const detector = new SpeechDetector();
  const timer = window.setInterval(() => {
    analyser.getFloatTimeDomainData(samples);
    if (detector.sample(levelOf(samples), performance.now())) onSpeech();
  }, SAMPLE_MS);
  return () => {
    window.clearInterval(timer);
    copy.stop();
    void context.close();
  };
}

/** While the microphone is muted, listens for speech, to say that nobody hears it. */
export class MutedSpeechWatch {
  private watched: { track: LocalAudioTrack; stop: () => void } | undefined;

  constructor(private readonly onSpeech: () => void) {}

  /** Listens to a muted microphone, or to nothing. */
  watch(muted: LocalAudioTrack | undefined): void {
    if (this.watched?.track === muted) return;
    this.stop();
    if (!muted) return;
    try {
      this.watched = { track: muted, stop: watchMutedSpeech(muted, this.onSpeech) };
    } catch {
      // No Web Audio here. The hint is a convenience; the call works without it.
    }
  }

  stop(): void {
    this.watched?.stop();
    this.watched = undefined;
  }
}
