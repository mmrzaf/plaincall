import { normalizeRoom } from './rooms';

/** How many rooms the start page remembers. */
export const RECENT_LIMIT = 5;

export interface RecentRoom {
  room: string;
  /** When this browser last joined it, in milliseconds since the epoch. */
  at: number;
}

/** Reads a stored list, keeping only well-formed, distinct rooms, newest first. */
export function parseRecent(raw: string | null): RecentRoom[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw ?? '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const valid: RecentRoom[] = [];
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null) continue;
    const { room, at } = item as Record<string, unknown>;
    const name = typeof room === 'string' ? normalizeRoom(room) : null;
    if (name && typeof at === 'number' && Number.isFinite(at)) valid.push({ room: name, at });
  }
  // Newest first, so a repeated room keeps its latest visit.
  const seen = new Set<string>();
  return valid
    .sort((a, b) => b.at - a.at)
    .filter((r) => !seen.has(r.room) && seen.add(r.room))
    .slice(0, RECENT_LIMIT);
}

/** Puts `room` first, dropping its older entry and anything past the limit. */
export function withRoom(list: RecentRoom[], room: string, at: number): RecentRoom[] {
  return [{ room, at }, ...list.filter((r) => r.room !== room)].slice(0, RECENT_LIMIT);
}

export function withoutRoom(list: RecentRoom[], room: string): RecentRoom[] {
  return list.filter((r) => r.room !== room);
}
