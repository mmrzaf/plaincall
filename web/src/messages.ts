import { RoomEvent, type Participant, type Room, type TextStreamReader } from 'livekit-client';

/*
 * Small messages between the people in a call, such as chat and raised hands.
 *
 * They travel as text streams, which always name their sender as LiveKit knows
 * them. Plain data messages do not: one from somebody whose arrival this
 * browser has not heard of yet comes without a name, just like one from the
 * server, so it could only be dropped or mistaken.
 */

/** How long a message waits for the news that its sender has joined. */
const INTRODUCTION_MS = 10_000;

/** Sends text to everyone in the call, or only to the people named in `to`. */
export async function sendMessage(room: Room, topic: string, text: string, to?: string[]): Promise<void> {
  await room.localParticipant.sendText(text, { topic, destinationIdentities: to, compress: false });
}

/** Calls `receive` with each message on a topic, and who sent it. Longer ones than `maxLength` are ignored. */
export function onMessage(room: Room, topic: string, maxLength: number, receive: (text: string, from: Participant) => void): void {
  room.registerTextStreamHandler(topic, (reader, { identity }) => {
    void (async () => {
      const text = await read(reader, maxLength);
      if (text === undefined) return;
      const from = await introduced(room, identity);
      if (from) receive(text, from);
    })().catch(() => undefined); // the sender left halfway through
  });
}

async function read(reader: TextStreamReader, maxLength: number): Promise<string | undefined> {
  let text = '';
  for await (const part of reader) {
    text += part;
    if (text.length > maxLength) return undefined;
  }
  return text;
}

/** The person with `identity`, once this browser knows them, or nothing if that never comes. */
function introduced(room: Room, identity: string): Promise<Participant | undefined> {
  const known = room.remoteParticipants.get(identity);
  if (known || !identity) return Promise.resolve(known);
  return new Promise((resolve) => {
    const finish = (participant?: Participant): void => {
      clearTimeout(timer);
      room.off(RoomEvent.ParticipantConnected, meet);
      resolve(participant);
    };
    const meet = (participant: Participant): void => {
      if (participant.identity === identity) finish(participant);
    };
    const timer = setTimeout(finish, INTRODUCTION_MS);
    room.on(RoomEvent.ParticipantConnected, meet);
  });
}
