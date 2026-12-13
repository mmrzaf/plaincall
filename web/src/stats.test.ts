import { describe, expect, it } from 'vitest';
import { formatRate, summarize, type Counters, type StatEntry } from './stats';

const entry = (id: string, type: string, timestamp: number, fields: Record<string, unknown> = {}): StatEntry => ({
  id,
  type,
  timestamp,
  ...fields,
});

function sample(at: number, sentBytes: number, receivedBytes: number) {
  const transport = [
    entry('pair', 'candidate-pair', at, { state: 'succeeded', nominated: true, localCandidateId: 'local', currentRoundTripTime: 0.042 }),
    entry('local', 'local-candidate', at, { candidateType: 'host', protocol: 'udp' }),
  ];
  const camera = [
    ...transport,
    entry('vp8', 'codec', at, { mimeType: 'video/VP8' }),
    entry('out-q', 'outbound-rtp', at, { kind: 'video', codecId: 'vp8', frameWidth: 320, frameHeight: 180, bytesSent: sentBytes / 4 }),
    entry('out-f', 'outbound-rtp', at, {
      kind: 'video',
      codecId: 'vp8',
      frameWidth: 1280,
      frameHeight: 720,
      framesPerSecond: 29.7,
      qualityLimitationReason: 'bandwidth',
      bytesSent: (sentBytes * 3) / 4,
    }),
  ];
  const remote = [
    ...transport,
    entry('in', 'inbound-rtp', at, { kind: 'video', bytesReceived: receivedBytes, packetsReceived: 980, packetsLost: 20 }),
  ];
  return { sent: [{ label: 'Camera', entries: camera }], received: [remote] };
}

describe('summarize', () => {
  it('reads the route, round trip and what is sent and received', () => {
    const counters: Counters = new Map();
    const first = sample(1000, 0, 0);
    const before = summarize(first.sent, first.received, counters);
    expect(before.route).toBe('Direct, UDP');
    expect(before.roundTripMs).toBe(42);
    expect(before.sent).toEqual([{ label: 'Camera', detail: '1280×720, 30 fps, VP8', kbps: undefined, limitedBy: 'bandwidth' }]);
    expect(before.received.streams).toBe(1);
    expect(before.received.lossPercent).toBeCloseTo(2);

    // Two seconds later: 500 kB sent is 2000 kbps, 250 kB received is 1000 kbps.
    const second = sample(3000, 500_000, 250_000);
    const after = summarize(second.sent, second.received, counters);
    expect(after.sent[0]?.kbps).toBeCloseTo(2000);
    expect(after.received.kbps).toBeCloseTo(1000);
  });

  it('names a relayed route', () => {
    const relayed = [
      entry('pair', 'candidate-pair', 1, { state: 'succeeded', localCandidateId: 'local' }),
      entry('local', 'local-candidate', 1, { candidateType: 'relay', protocol: 'udp', relayProtocol: 'tls' }),
    ];
    expect(summarize([], [relayed], new Map()).route).toBe('Relayed (TURN over TLS)');
  });

  it('copes with nothing at all', () => {
    expect(summarize([], [], new Map())).toEqual({
      route: undefined,
      roundTripMs: undefined,
      sent: [],
      received: { streams: 0, kbps: undefined, lossPercent: undefined },
    });
  });
});

describe('formatRate', () => {
  it('uses kbps below a megabit and Mbps above', () => {
    expect(formatRate(undefined)).toBe('…');
    expect(formatRate(640.4)).toBe('640 kbps');
    expect(formatRate(2450)).toBe('2.5 Mbps');
  });
});
