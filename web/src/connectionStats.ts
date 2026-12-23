import { Track, type Room } from 'livekit-client';
import { summarize, type Counters, type SentTrack, type StatEntry } from './stats';

const INTERVAL_MS = 2000;

const SOURCE_LABELS: Partial<Record<Track.Source, string>> = {
  [Track.Source.Camera]: 'Camera',
  [Track.Source.Microphone]: 'Microphone',
  [Track.Source.ScreenShare]: 'Screen',
  [Track.Source.ScreenShareAudio]: 'Screen audio',
};

/** What is being sent and received, as Settings shows it. */
export type ConnectionSummary = ReturnType<typeof summarize>;

/** Measures the connection every two seconds, and shows the result, until `signal` is aborted. */
export async function measureConnection(room: Room, show: (summary: ConnectionSummary) => void, signal: AbortSignal): Promise<void> {
  const counters: Counters = new Map();
  while (!signal.aborted) {
    const [sent, received] = await Promise.all([sentTracks(room), receivedTracks(room)]);
    if (signal.aborted) return;
    show(summarize(sent, received, counters));
    await new Promise((resolve) => setTimeout(resolve, INTERVAL_MS));
  }
}

function sentTracks(room: Room): Promise<SentTrack[]> {
  return Promise.all(
    [...room.localParticipant.trackPublications.values()]
      .filter((publication) => publication.track && !publication.isMuted)
      .map(async ({ source, track }) => ({ label: SOURCE_LABELS[source] ?? 'Media', entries: await statEntries(track) })),
  );
}

function receivedTracks(room: Room): Promise<StatEntry[][]> {
  return Promise.all(
    [...room.remoteParticipants.values()].flatMap((participant) =>
      [...participant.trackPublications.values()].filter((p) => p.isSubscribed).map((p) => statEntries(p.track)),
    ),
  );
}

async function statEntries(track: Track | undefined): Promise<StatEntry[]> {
  const report = await track?.getRTCStatsReport().catch(() => undefined);
  return report ? ([...report.values()] as StatEntry[]) : [];
}
