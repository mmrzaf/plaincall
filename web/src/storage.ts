// Settings kept in this browser. Storage can be unavailable (private modes,
// blocked cookies), so every access tolerates failure.

import { isDataSaver, isShareMode, type DataSaver, type ShareMode } from './media';
import { parseRecent, withRoom, withoutRoom, type RecentRoom } from './recent';

const PREFIX = 'plaincall.';

function read(name: string): string | null {
  try {
    return window.localStorage.getItem(PREFIX + name);
  } catch {
    return null;
  }
}

function write(name: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(PREFIX + name);
    else window.localStorage.setItem(PREFIX + name, value);
  } catch {
    // Nothing useful to do; the setting just will not be remembered.
  }
}

export type DeviceKind = 'audioinput' | 'audiooutput' | 'videoinput';
export type DeviceChoices = Partial<Record<DeviceKind, string>>;

export interface Preferences {
  micOn: boolean;
  cameraOn: boolean;
  mirror: boolean;
  /** Chime when someone asks to join, and when a wait to get in is over. */
  sounds: boolean;
}

const DEFAULT_PREFERENCES: Preferences = { micOn: true, cameraOn: true, mirror: true, sounds: true };

export const storage = {
  getName: (): string => read('name') ?? '',
  setName: (name: string): void => write('name', name),

  getShareMode: (): ShareMode => {
    const stored = read('share');
    return isShareMode(stored) ? stored : 'text';
  },
  setShareMode: (mode: ShareMode): void => write('share', mode),

  getDataSaver: (): DataSaver => {
    const stored = read('saver');
    return isDataSaver(stored) ? stored : 'off';
  },
  setDataSaver: (level: DataSaver): void => write('saver', level),

  getKey: (): string => read('key') ?? '',
  setKey: (key: string): void => write('key', key),
  clearKey: (): void => write('key', null),

  getDevices(): DeviceChoices {
    try {
      const parsed: unknown = JSON.parse(read('devices') ?? '{}');
      if (typeof parsed !== 'object' || parsed === null) return {};
      const choices: DeviceChoices = {};
      for (const kind of ['audioinput', 'audiooutput', 'videoinput'] as const) {
        const id = (parsed as Record<string, unknown>)[kind];
        if (typeof id === 'string' && id) choices[kind] = id;
      }
      return choices;
    } catch {
      return {};
    }
  },
  setDevices: (choices: DeviceChoices): void => write('devices', JSON.stringify(choices)),

  getPreferences(): Preferences {
    try {
      const parsed: unknown = JSON.parse(read('preferences') ?? '{}');
      const source = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
      const flag = (name: keyof Preferences): boolean =>
        typeof source[name] === 'boolean' ? (source[name] as boolean) : DEFAULT_PREFERENCES[name];
      return { micOn: flag('micOn'), cameraOn: flag('cameraOn'), mirror: flag('mirror'), sounds: flag('sounds') };
    } catch {
      return { ...DEFAULT_PREFERENCES };
    }
  },
  setPreferences: (preferences: Preferences): void => write('preferences', JSON.stringify(preferences)),

  /** Rooms this browser joined lately, newest first. They never leave the browser. */
  getRecentRooms: (): RecentRoom[] => parseRecent(read('recent')),
  addRecentRoom: (room: string): void => write('recent', JSON.stringify(withRoom(parseRecent(read('recent')), room, Date.now()))),
  forgetRecentRoom: (room: string): void => write('recent', JSON.stringify(withoutRoom(parseRecent(read('recent')), room))),
};
