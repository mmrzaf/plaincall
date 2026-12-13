import { describe, expect, it } from 'vitest';
import { RECENT_LIMIT, parseRecent, withRoom, withoutRoom } from './recent';

describe('recent rooms', () => {
  it('puts the latest room first, once, and keeps only a few', () => {
    let list = withRoom([], 'standup', 1);
    list = withRoom(list, 'design-review', 2);
    list = withRoom(list, 'standup', 3);
    expect(list.map((r) => r.room)).toEqual(['standup', 'design-review']);
    for (let i = 0; i < 10; i++) list = withRoom(list, `room-${i}`, 10 + i);
    expect(list).toHaveLength(RECENT_LIMIT);
    expect(list[0]?.room).toBe('room-9');
  });

  it('forgets a room on request', () => {
    expect(withoutRoom(withRoom([], 'standup', 1), 'standup')).toEqual([]);
  });

  it('reads back only well-formed entries', () => {
    expect(parseRecent(null)).toEqual([]);
    expect(parseRecent('nope')).toEqual([]);
    expect(parseRecent('{"room":"standup"}')).toEqual([]);
    const raw = JSON.stringify([
      { room: 'Standup', at: 1 },
      { room: 'standup', at: 5 },
      { room: 'x', at: 2 },
      { room: 'design-review', at: 'yesterday' },
      { room: 'retro', at: 3 },
      null,
    ]);
    expect(parseRecent(raw)).toEqual([
      { room: 'standup', at: 5 },
      { room: 'retro', at: 3 },
    ]);
  });
});
