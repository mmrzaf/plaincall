import {
  AudioPresets,
  LocalVideoTrack,
  VideoPresets,
  type ScreenShareCaptureOptions,
  type TrackPublishOptions,
  type VideoCaptureOptions,
} from 'livekit-client';

/*
 * Capture and publish settings. LiveKit adapts what each viewer receives from
 * these: the camera goes out in three sizes, and each viewer gets the one that
 * fits their tile and their connection.
 */

/** The camera, captured at 720p. */
export const CAMERA_CAPTURE: Pick<VideoCaptureOptions, 'resolution'> = { resolution: VideoPresets.h720.resolution };

/** The camera in three layers: 180p, 360p and 720p. */
export const CAMERA_PUBLISH: TrackPublishOptions = {
  videoEncoding: VideoPresets.h720.encoding,
  simulcast: true,
  videoSimulcastLayers: [VideoPresets.h180, VideoPresets.h360],
};

/**
 * What a screen share is for. "text" keeps every pixel sharp at a modest
 * frame rate, for slides, documents and code. "motion" keeps video smooth, for
 * demos and clips.
 */
export type ShareMode = 'text' | 'motion';

export const SHARE_MODES: readonly { id: ShareMode; label: string }[] = [
  { id: 'text', label: 'Text and slides' },
  { id: 'motion', label: 'Video and motion' },
];

export function isShareMode(value: unknown): value is ShareMode {
  return value === 'text' || value === 'motion';
}

const SHARE_FRAME_RATE: Record<ShareMode, number> = { text: 15, motion: 30 };

/** What to capture for a screen share. Shared audio is kept as it is, not cleaned up like a voice. */
export function shareCapture(mode: ShareMode): ScreenShareCaptureOptions {
  return {
    resolution: { width: 1920, height: 1080, frameRate: SHARE_FRAME_RATE[mode] },
    contentHint: mode,
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    systemAudio: 'include',
    selfBrowserSurface: 'exclude',
    surfaceSwitching: 'include',
  };
}

/*
 * How a screen share goes out. A text share is one full-size layer: with
 * smaller layers beside it, a viewer whose tile is a little smaller than the
 * screen gets the half-size layer scaled up, and text turns soft. A text share
 * needs little bandwidth anyway, since it changes rarely. A motion share keeps
 * a half-size layer, so viewers on weak connections still get a smooth picture.
 *
 * Switching mode while sharing changes what the encoder is told (see
 * applyShareMode) but keeps the layers the share started with, so the share
 * never restarts.
 *
 * VP8 is the codec: livekit-client forces VP9 and AV1 screen shares to the
 * "motion" content hint to avoid Chrome encoder bugs, which gives up the text
 * sharpness those codecs would bring.
 */
export function sharePublish(mode: ShareMode): TrackPublishOptions {
  return {
    videoCodec: 'vp8',
    screenShareEncoding: { maxBitrate: 4_000_000, maxFramerate: 30 },
    simulcast: mode === 'motion',
    degradationPreference: shareDegradation(mode),
    // Shared audio is music and film more often than speech, and often stereo.
    audioPreset: AudioPresets.musicHighQualityStereo,
    forceStereo: true,
    dtx: false,
    red: false,
  };
}

/** Degradation preference for a share mode: text keeps its pixels, motion keeps its frames. */
export function shareDegradation(mode: ShareMode): RTCDegradationPreference {
  return mode === 'text' ? 'maintain-resolution' : 'maintain-framerate';
}

/** Switches a screen share that is already going out to another mode. */
export async function applyShareMode(track: LocalVideoTrack, mode: ShareMode): Promise<void> {
  const media = track.mediaStreamTrack;
  media.contentHint = mode;
  await media.applyConstraints({ ...media.getConstraints(), frameRate: SHARE_FRAME_RATE[mode] });
  await track.setDegradationPreference(shareDegradation(mode));
}

/**
 * How much a viewer saves. "low" receives other people's cameras at their
 * smallest size; screen shares stay sharp. "audio" stops all video both ways.
 */
export type DataSaver = 'off' | 'low' | 'audio';

export const DATA_SAVER_LEVELS: readonly { id: DataSaver; label: string; hint: string }[] = [
  { id: 'off', label: 'Off', hint: 'Video adapts to your connection.' },
  { id: 'low', label: 'Smaller video', hint: 'Other people’s cameras use less data. Shared screens stay sharp.' },
  { id: 'audio', label: 'Audio only', hint: 'Turns off your camera and stops all video.' },
];

export function isDataSaver(value: unknown): value is DataSaver {
  return value === 'off' || value === 'low' || value === 'audio';
}
