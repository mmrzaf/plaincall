/** Plays the chime on a speaker, or on the default one. Fails when the browser cannot. */
export async function playChime(speaker?: string): Promise<void> {
  const url = URL.createObjectURL(chimeWav());
  const player = new Audio(url);
  const release = (): void => URL.revokeObjectURL(url);
  player.addEventListener('ended', release, { once: true });
  try {
    if (speaker && 'setSinkId' in player) await player.setSinkId(speaker);
    await player.play();
  } catch (error) {
    release();
    throw error;
  }
}

/** A short two-note chime as a WAV file. */
export function chimeWav(sampleRate = 24000): Blob {
  const notes = [
    { frequency: 660, seconds: 0.18 },
    { frequency: 880, seconds: 0.32 },
  ];
  const total = Math.round(notes.reduce((sum, n) => sum + n.seconds, 0) * sampleRate);
  const view = new DataView(new ArrayBuffer(44 + total * 2));
  const ascii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + total * 2, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, total * 2, true);

  let offset = 44;
  for (const note of notes) {
    const length = Math.round(note.seconds * sampleRate);
    for (let i = 0; i < length; i++) {
      // A quick fade in and a long fade out keep it soft and click-free.
      const t = i / sampleRate;
      const envelope = Math.min(1, t / 0.01) * Math.exp(-4 * (t / note.seconds));
      const sample = 0.35 * envelope * Math.sin(2 * Math.PI * note.frequency * t);
      view.setInt16(offset, Math.round(sample * 0x7fff), true);
      offset += 2;
    }
  }
  return new Blob([view.buffer], { type: 'audio/wav' });
}
