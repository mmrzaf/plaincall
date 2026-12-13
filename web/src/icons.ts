import {
  ArrowRight,
  Check,
  Copy,
  Crown,
  Hand,
  LoaderCircle,
  Lock,
  LockOpen,
  Mic,
  MessageSquare,
  MicOff,
  MonitorOff,
  MonitorUp,
  Move,
  PhoneOff,
  Pin,
  PinOff,
  Settings,
  Shuffle,
  SignalLow,
  UserX,
  Volume2,
  Users,
  Video,
  VideoOff,
  X,
  createElement,
  type IconNode,
} from 'lucide';

const ICONS = {
  arrowRight: ArrowRight,
  check: Check,
  copy: Copy,
  crown: Crown,
  hand: Hand,
  loader: LoaderCircle,
  lock: Lock,
  lockOpen: LockOpen,
  mic: Mic,
  message: MessageSquare,
  micOff: MicOff,
  monitorOff: MonitorOff,
  monitorUp: MonitorUp,
  move: Move,
  phoneOff: PhoneOff,
  pin: Pin,
  pinOff: PinOff,
  settings: Settings,
  shuffle: Shuffle,
  signalLow: SignalLow,
  userX: UserX,
  volume: Volume2,
  users: Users,
  video: Video,
  videoOff: VideoOff,
  x: X,
} satisfies Record<string, IconNode>;

export type IconName = keyof typeof ICONS;

/** Returns a decorative SVG icon. */
export function icon(name: IconName, size = 20): SVGElement {
  const svg = createElement(ICONS[name], { width: size, height: size, 'aria-hidden': 'true', focusable: 'false' });
  svg.classList.add('icon');
  return svg;
}

/** Replaces the contents of an element with an icon. */
export function setIcon(element: Element, name: IconName, size = 20): void {
  element.replaceChildren(icon(name, size));
}
