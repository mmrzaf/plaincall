/** What a key press in a call asks for. */
export type ShortcutAction = 'microphone' | 'camera' | 'hand' | 'chat' | 'people' | 'help' | 'talk';

export const SHORTCUTS: readonly { keys: string; action: ShortcutAction; label: string }[] = [
  { keys: 'M', action: 'microphone', label: 'Mute or unmute' },
  { keys: 'V', action: 'camera', label: 'Start or stop video' },
  { keys: 'Space', action: 'talk', label: 'Hold to talk while muted' },
  { keys: 'H', action: 'hand', label: 'Raise or lower your hand' },
  { keys: 'C', action: 'chat', label: 'Open or close chat' },
  { keys: 'P', action: 'people', label: 'Open or close people' },
  { keys: '?', action: 'help', label: 'Show these shortcuts' },
];

/** The keys of the shortcut for an action, as the aria-keyshortcuts attribute spells them. */
export function keysFor(action: ShortcutAction): string {
  return SHORTCUTS.find((s) => s.action === action)?.keys ?? '';
}

export interface KeyPress {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  repeat: boolean;
  /** The element the press is aimed at. */
  target: { tagName?: string; isContentEditable?: boolean; type?: string } | null;
}

/**
 * Maps a key press to a shortcut, or nothing. Presses with a modifier are the
 * browser's, presses while typing are the text's, and Space on a button or
 * link is that control's own.
 */
export function shortcutFor(press: KeyPress): ShortcutAction | undefined {
  if (press.ctrlKey || press.metaKey || press.altKey || press.repeat) return undefined;
  const tag = press.target?.tagName?.toLowerCase() ?? '';
  if (press.target?.isContentEditable || tag === 'textarea' || tag === 'select') return undefined;
  if (tag === 'input' && press.target?.type !== 'checkbox') return undefined;
  // Space belongs to whatever control has focus: a button, link, summary or checkbox.
  if (press.key === ' ') return ['button', 'a', 'summary', 'input'].includes(tag) ? undefined : 'talk';
  switch (press.key.toLowerCase()) {
    case 'm':
      return 'microphone';
    case 'v':
      return 'camera';
    case 'h':
      return 'hand';
    case 'c':
      return 'chat';
    case 'p':
      return 'people';
    case '?':
      return 'help';
    default:
      return undefined;
  }
}
