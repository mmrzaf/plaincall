// Turns WebRTC statistics into the few facts that explain a bad call: how
// media travels, how long a round trip takes, what goes out and what comes in.

/** One entry of an RTCStatsReport, read loosely: browsers differ in fields. */
export type StatEntry = { id: string; type: string; timestamp: number } & Record<string, unknown>;

/** The statistics of one published track. */
export interface SentTrack {
  /** What the track is, such as "Camera" or "Microphone". */
  label: string;
  entries: StatEntry[];
}

export interface SentLine {
  label: string;
  /** Such as "1280×720, 30 fps, VP8", or "Opus". */
  detail: string;
  kbps?: number;
  /** Why the browser sends less than it could. */
  limitedBy?: 'bandwidth' | 'cpu';
}

export interface ConnectionSummary {
  /** Such as "Direct, UDP" or "Relayed (TURN over TLS)". */
  route?: string;
  roundTripMs?: number;
  sent: SentLine[];
  received: { streams: number; kbps?: number; lossPercent?: number };
}

/** Byte counters from the previous sample, to turn totals into rates. */
export type Counters = Map<string, { bytes: number; at: number }>;

const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
const str = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

/**
 * Summarizes one sample. `previous` holds the counters of the last sample and
 * is updated in place, so rates appear from the second sample on.
 */
export function summarize(sent: SentTrack[], received: StatEntry[][], previous: Counters): ConnectionSummary {
  const all = new Map<string, StatEntry>();
  for (const entry of [...sent.flatMap((t) => t.entries), ...received.flat()]) all.set(entry.id, entry);
  const seen: Counters = new Map();

  const rate = (entry: StatEntry, field: 'bytesSent' | 'bytesReceived'): number | undefined => {
    const bytes = num(entry[field]);
    if (bytes === undefined) return undefined;
    seen.set(entry.id, { bytes, at: entry.timestamp });
    const last = previous.get(entry.id);
    if (!last || entry.timestamp <= last.at || bytes < last.bytes) return undefined;
    return ((bytes - last.bytes) * 8) / (entry.timestamp - last.at);
  };
  const sum = (values: (number | undefined)[]): number | undefined =>
    values.some((v) => v !== undefined) ? values.reduce<number>((total, v) => total + (v ?? 0), 0) : undefined;
  const codec = (entry: StatEntry): string | undefined => {
    const mime = str(all.get(str(entry['codecId']) ?? '')?.['mimeType']);
    return mime?.split('/')[1]?.replace(/^opus$/i, 'Opus');
  };

  const lines = sent.flatMap((track): SentLine[] => {
    const outbound = track.entries.filter((e) => e.type === 'outbound-rtp');
    if (outbound.length === 0) return [];
    // Simulcast sends several layers; the largest one says what is sent at best.
    const active = outbound.filter((e) => e['active'] !== false);
    const largest = [...active].sort((a, b) => (num(b['frameWidth']) ?? 0) - (num(a['frameWidth']) ?? 0))[0] ?? outbound[0]!;
    const width = num(largest['frameWidth']);
    const height = num(largest['frameHeight']);
    const fps = num(largest['framesPerSecond']);
    const parts = [
      width && height ? `${width}×${height}` : undefined,
      fps !== undefined ? `${Math.round(fps)} fps` : undefined,
      codec(largest),
    ].filter(Boolean);
    const reason = str(largest['qualityLimitationReason']);
    return [
      {
        label: track.label,
        detail: parts.join(', '),
        kbps: sum(outbound.map((e) => rate(e, 'bytesSent'))),
        limitedBy: reason === 'bandwidth' || reason === 'cpu' ? reason : undefined,
      },
    ];
  });

  const inbound = [...all.values()].filter((e) => e.type === 'inbound-rtp');
  const lost = sum(inbound.map((e) => num(e['packetsLost'])));
  const got = sum(inbound.map((e) => num(e['packetsReceived'])));
  const receivedKbps = sum(inbound.map((e) => rate(e, 'bytesReceived')));

  // The candidate pair in use, and the local end of it, give the route.
  const pair =
    [...all.values()].find((e) => e.type === 'candidate-pair' && e['nominated'] === true && e['state'] === 'succeeded') ??
    [...all.values()].find((e) => e.type === 'candidate-pair' && e['state'] === 'succeeded');
  const local = pair ? all.get(str(pair['localCandidateId']) ?? '') : undefined;
  const rtt = num(pair?.['currentRoundTripTime']);

  previous.clear();
  for (const [id, value] of seen) previous.set(id, value);

  return {
    route: local ? routeOf(local) : undefined,
    roundTripMs: rtt !== undefined ? Math.round(rtt * 1000) : undefined,
    sent: lines,
    received: {
      streams: inbound.length,
      kbps: receivedKbps,
      lossPercent: lost !== undefined && got !== undefined && lost + got > 0 ? (100 * lost) / (lost + got) : undefined,
    },
  };
}

function routeOf(candidate: StatEntry): string | undefined {
  const protocol = str(candidate['protocol'])?.toUpperCase();
  if (candidate['candidateType'] === 'relay') {
    const relay = str(candidate['relayProtocol'])?.toUpperCase();
    return relay ? `Relayed (TURN over ${relay})` : 'Relayed (TURN)';
  }
  return protocol ? `Direct, ${protocol}` : undefined;
}

/** Formats a rate in kilobits per second, as people read it. */
export function formatRate(kbps: number | undefined): string {
  if (kbps === undefined) return '…';
  return kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbps` : `${Math.round(kbps)} kbps`;
}
