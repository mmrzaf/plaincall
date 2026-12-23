import type { Participant, Room, TextStreamHandler } from 'livekit-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { onMessage } from './messages';

/** The part of a LiveKit room that receiving uses. */
class FakeRoom {
  /** Whoever waits for someone to join. */
  readonly waiting = new Set<(participant: Participant) => void>();
  remoteParticipants = new Map<string, Participant>();
  private handler: TextStreamHandler = () => {};
  registerTextStreamHandler(_topic: string, handler: TextStreamHandler): void {
    this.handler = handler;
  }
  on(_event: string, listener: (participant: Participant) => void): void {
    this.waiting.add(listener);
  }
  off(_event: string, listener: (participant: Participant) => void): void {
    this.waiting.delete(listener);
  }
  arrive(identity: string): void {
    const participant = { identity } as Participant;
    this.remoteParticipants.set(identity, participant);
    for (const listener of [...this.waiting]) listener(participant);
  }
  deliver(identity: string, ...parts: string[]): void {
    async function* stream(): AsyncGenerator<string> {
      yield* parts;
    }
    this.handler(stream() as unknown as Parameters<TextStreamHandler>[0], { identity });
  }
}

function listen(maxLength = 100): { room: FakeRoom; got: string[] } {
  const room = new FakeRoom();
  const got: string[] = [];
  onMessage(room as unknown as Room, 'chat', maxLength, (text, from) => got.push(`${from.identity}: ${text}`));
  return { room, got };
}

/** Lets everything that waits only for promises finish. */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

afterEach(() => vi.useRealTimers());

describe('onMessage', () => {
  it('names the sender', async () => {
    const { room, got } = listen();
    room.arrive('p_gus');
    room.deliver('p_gus', 'hel', 'lo');
    await settle();
    expect(got).toEqual(['p_gus: hello']);
  });

  it('keeps messages that overtake the news of their sender joining, in order', async () => {
    const { room, got } = listen();
    room.deliver('p_gus', 'one');
    room.deliver('p_gus', 'two');
    await settle();
    room.arrive('p_ada');
    await settle();
    expect(got).toEqual([]);
    room.arrive('p_gus');
    await settle();
    expect(got).toEqual(['p_gus: one', 'p_gus: two']);
    expect(room.waiting.size).toBe(0);
  });

  it('ignores messages from nobody, and gives up on someone who never appears', async () => {
    vi.useFakeTimers();
    const { room, got } = listen();
    room.deliver('', 'from the server');
    room.deliver('p_ghost', 'boo');
    await settle();
    expect(room.waiting.size).toBe(1);
    vi.runAllTimers();
    await settle();
    expect(room.waiting.size).toBe(0);
    room.arrive('p_ghost');
    await settle();
    expect(got).toEqual([]);
  });

  it('ignores messages that are too long', async () => {
    const { room, got } = listen(5);
    room.arrive('p_gus');
    room.deliver('p_gus', '123', '456');
    room.deliver('p_gus', '12345');
    await settle();
    expect(got).toEqual(['p_gus: 12345']);
  });
});
