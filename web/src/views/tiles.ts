import { Participant, Room, Track } from 'livekit-client';
import { h, setText } from '../dom';
import { icon, setIcon } from '../icons';
import { computeGrid } from '../layout';

const GAP = 10;

interface Tile {
  /** Who the tile shows. */
  identity: string;
  el: HTMLElement;
  /** Pins or unpins the person. Only camera tiles have one. */
  pin?: HTMLButtonElement;
  media: HTMLElement;
  video: HTMLVideoElement;
  avatar: HTMLElement;
  label: HTMLElement;
  badges: HTMLElement;
  track?: Track;
}

export interface StageState {
  /** Mirror the local camera, like a mirror would. */
  mirrorSelf: boolean;
  /** The person shown large by this viewer, if any. */
  pinned?: string;
  /** Whether this browser is in the call, not still joining it or cut off from it. */
  connected: boolean;
  /** Whoever has a hand up. */
  hands: { has(identity: string): boolean };
}

/**
 * The area that shows everyone in the call: screen shares in a large stage and
 * one tile per participant.
 */
export class Stage {
  readonly el: HTMLElement;
  private readonly grid = h('section', { class: 'grid', 'aria-label': 'Participants' });
  private readonly screens = h('section', { class: 'screens', 'aria-label': 'Shared screens' });
  private readonly tiles = new Map<string, Tile>();
  private readonly shares = new Map<string, Tile>();
  private readonly pinnedTiles = new Map<string, Tile>();
  private readonly observer: ResizeObserver;
  private tileCount = 1;
  /** Where your own small tile sits when it is in a corner. */
  private corner: Corner = 'bottom-right';
  /** Moves your corner tile without dragging, for keyboards and switches. */
  private readonly moveSelf = h(
    'button',
    { class: 'tile-move', type: 'button', 'aria-label': 'Move your tile to the next corner', title: 'Move to the next corner' },
    icon('move', 16),
  );

  /**
   * @param waiting What to show while nobody else is in the call.
   */
  constructor(
    private readonly onPin: (identity: string) => void = () => {},
    private readonly waiting: HTMLElement = h('div'),
  ) {
    this.waiting.classList.add('waiting-others');
    this.el = h('main', { class: 'stage' }, this.screens, this.grid, this.waiting);
    this.observer = new ResizeObserver(() => this.fit());
    this.observer.observe(this.grid);
    this.el.addEventListener('pointerdown', (event) => this.dragSelf(event));
    this.moveSelf.addEventListener('click', () => {
      const order: Corner[] = ['bottom-right', 'bottom-left', 'top-left', 'top-right'];
      this.corner = order[(order.indexOf(this.corner) + 1) % order.length] as Corner;
      const tile = this.moveSelf.closest<HTMLElement>('.self-view');
      if (tile) tile.dataset['corner'] = this.corner;
    });
  }

  /** Lets your own corner tile be dragged out of the way; it settles in the nearest corner. */
  private dragSelf(event: PointerEvent): void {
    const tile = event.target instanceof Element ? event.target.closest<HTMLElement>('.self-view') : null;
    if (!tile || (event.target instanceof Element && event.target.closest('button')) || event.button !== 0) return;
    event.preventDefault();
    tile.setPointerCapture(event.pointerId);
    tile.classList.add('dragging');
    const startX = event.clientX;
    const startY = event.clientY;
    const move = (e: PointerEvent): void => {
      tile.style.translate = `${e.clientX - startX}px ${e.clientY - startY}px`;
    };
    const drop = (): void => {
      tile.removeEventListener('pointermove', move);
      tile.removeEventListener('pointerup', drop);
      tile.removeEventListener('pointercancel', drop);
      tile.classList.remove('dragging');
      const stage = this.el.getBoundingClientRect();
      const box = tile.getBoundingClientRect();
      const right = box.left + box.width / 2 > stage.left + stage.width / 2;
      const bottom = box.top + box.height / 2 > stage.top + stage.height / 2;
      this.corner = `${bottom ? 'bottom' : 'top'}-${right ? 'right' : 'left'}`;
      tile.dataset['corner'] = this.corner;
      tile.style.translate = '';
    };
    tile.addEventListener('pointermove', move);
    tile.addEventListener('pointerup', drop);
    tile.addEventListener('pointercancel', drop);
  }

  /** Whether the stage offers the link, because nobody else is here. */
  get inviting(): boolean {
    return !this.waiting.hidden;
  }

  destroy(): void {
    this.observer.disconnect();
  }

  update(room: Room, state: StageState): void {
    const participants: Participant[] = [room.localParticipant, ...room.remoteParticipants.values()];

    // One tile per participant, showing their camera or an avatar.
    const cameraTiles = this.reconcile(this.tiles, participants, (p) => p.identity, (id) => createTile(id, 'participant-tile', this.onPin));
    participants.forEach((participant, index) => {
      const tile = cameraTiles[index] as Tile;
      const local = participant === room.localParticipant;
      this.updateCamera(tile, participant, local, local && state.mirrorSelf, state.hands.has(participant.identity));
      const pinned = participant.identity === state.pinned;
      tile.el.classList.toggle('pinned', pinned);
      if (tile.pin) {
        tile.pin.setAttribute('aria-label', `${pinned ? 'Unpin' : 'Pin'} ${displayName(participant)}`);
        tile.pin.setAttribute('aria-pressed', String(pinned));
        setIcon(tile.pin, pinned ? 'pinOff' : 'pin', 16);
      }
    });
    placeInOrder(this.grid, cameraTiles.map((tile) => tile.el));

    // Large tiles: one for a pinned person, and one per screen share.
    const featured = participants.filter((p) => p.identity === state.pinned);
    const pinnedTiles = this.reconcile(this.pinnedTiles, featured, (p) => p.identity, (id) => createTile(id, 'screen-tile pinned-tile', this.onPin, true));
    featured.forEach((participant, index) => {
      const tile = pinnedTiles[index] as Tile;
      const local = participant === room.localParticipant;
      this.updateCamera(tile, participant, local, local && state.mirrorSelf, state.hands.has(participant.identity));
      tile.pin?.setAttribute('aria-label', `Unpin ${displayName(participant)}`);
    });

    const sharing = participants.filter((p) => screenTrack(p) !== undefined);
    const shareTiles = this.reconcile(this.shares, sharing, (p) => p.identity, (id) => createTile(id, 'screen-tile'));
    sharing.forEach((participant, index) => {
      const tile = shareTiles[index] as Tile;
      const local = participant === room.localParticipant;
      setVideo(tile, screenTrack(participant));
      setText(tile.label, local ? 'Your screen' : `${displayName(participant)}’s screen`);
    });
    const large = [...pinnedTiles, ...shareTiles];
    placeInOrder(this.screens, large.map((tile) => tile.el));

    this.el.classList.toggle('sharing', large.length > 0);
    this.screens.dataset['count'] = String(large.length);

    // Alone, or with one other person and nothing shared, your own tile moves
    // to a corner: the other person fills the stage, or the stage says who
    // to invite.
    const others = participants.length - 1;
    const cornered = large.length === 0 && others <= 1;
    const self = cameraTiles[0] as Tile;
    self.el.classList.toggle('self-view', cornered);
    self.el.dataset['corner'] = this.corner;
    if (this.moveSelf.parentElement !== self.media) self.media.append(this.moveSelf);
    this.moveSelf.hidden = !cornered;
    // With one other person, who fills the stage already, pinning changes nothing.
    for (const tile of cameraTiles) if (tile.pin) tile.pin.hidden = cornered;
    this.el.classList.toggle('alone', cornered && others === 0);
    this.waiting.hidden = !(cornered && others === 0 && state.connected);
    this.tileCount = cornered ? 1 : participants.length;
    this.fit();
  }

  /** Sizes camera tiles to make the best use of the space when nothing is shared. */
  private fit(): void {
    const width = this.grid.clientWidth;
    const height = this.grid.clientHeight;
    if (width === 0 || height === 0) return;
    const aspect = width >= height ? 16 / 9 : 3 / 4;
    const layout = computeGrid(this.tileCount, width, height, GAP, aspect);
    this.grid.style.setProperty('--tile-w', `${layout.tileWidth}px`);
    this.grid.style.setProperty('--tile-h', `${layout.tileHeight}px`);
  }

  private updateCamera(tile: Tile, participant: Participant, local: boolean, mirror: boolean, hand: boolean): void {
    const publication = participant.getTrackPublication(Track.Source.Camera);
    setVideo(tile, publication && !publication.isMuted ? publication.track : undefined);
    tile.video.classList.toggle('mirror', mirror);

    const name = displayName(participant);
    setText(tile.label, local ? `${name} (you)` : name);
    setText(tile.avatar, initials(name));
    tile.el.classList.toggle('speaking', participant.isSpeaking);

    const quality = participant.connectionQuality;
    tile.badges.replaceChildren(
      ...[
        hand ? badge('hand', 'Hand raised', 'hand') : null,
        participant.attributes['role'] === 'member' ? badge('crown', 'Host') : null,
        participant.isMicrophoneEnabled ? null : badge('micOff', 'Muted'),
        quality === 'poor' || quality === 'lost' ? badge('signal', 'Poor connection', 'warn weak') : null,
      ].filter((node): node is HTMLElement => node !== null),
    );
  }

  /** Keeps `tiles` in step with `items`, creating and removing tiles as needed. */
  private reconcile<T>(tiles: Map<string, Tile>, items: T[], key: (item: T) => string, create: (id: string) => Tile): Tile[] {
    const wanted = new Set(items.map(key));
    for (const [id, tile] of tiles) {
      if (wanted.has(id)) continue;
      setVideo(tile, undefined);
      tile.el.remove();
      tiles.delete(id);
    }
    return items.map((item) => {
      const id = key(item);
      let tile = tiles.get(id);
      if (!tile) {
        tile = create(id);
        tiles.set(id, tile);
      }
      return tile;
    });
  }
}

type Corner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

function createTile(identity: string, className: string, onPin?: (identity: string) => void, pinned = false): Tile {
  const video = h('video', { autoplay: true, playsInline: true, muted: true });
  const avatar = h('div', { class: 'avatar', 'aria-hidden': 'true' });
  const pin = onPin
    ? h(
        'button',
        { class: 'tile-pin', type: 'button', onclick: () => onPin(identity) },
      )
    : undefined;
  if (pin) setIcon(pin, pinned ? 'pinOff' : 'pin', 16);
  const media = h('div', { class: 'tile-media' }, video, avatar, pin);
  // The avatar stays until a picture arrives, so a tile is never a black box.
  const showPicture = (): void => {
    media.classList.toggle('has-video', video.srcObject !== null && video.readyState >= 2);
  };
  video.addEventListener('loadeddata', showPicture);
  video.addEventListener('emptied', showPicture);
  const label = h('span', { class: 'tile-name' });
  const badges = h('span', { class: 'tile-badges' });
  const el = h('article', { class: className }, media, h('div', { class: 'tile-bar' }, label, badges));
  return { identity, el, media, video, avatar, label, badges, pin };
}

/** Points a tile's video at `track`, releasing the previous one. */
function setVideo(tile: Tile, track: Track | undefined): void {
  if (tile.track !== track) {
    tile.track?.detach(tile.video);
    tile.track = track;
    track?.attach(tile.video);
  }
  tile.media.classList.toggle('has-video', track !== undefined && tile.video.readyState >= 2);
}

function screenTrack(participant: Participant): Track | undefined {
  const publication = participant.getTrackPublication(Track.Source.ScreenShare);
  return publication && !publication.isMuted ? publication.track : undefined;
}

function badge(name: 'crown' | 'hand' | 'micOff' | 'signal', title: string, kind = ''): HTMLElement {
  return h('span', { class: `badge ${kind}`.trim(), title }, icon(name, 14));
}

export function displayName(participant: Participant): string {
  return participant.name || 'Guest';
}

export function initials(name: string): string {
  const letters = name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => Array.from(word)[0] ?? '');
  return letters.join('').toUpperCase() || '?';
}

/** Puts `elements` in `parent` in the given order, moving only what has to move. */
function placeInOrder(parent: HTMLElement, elements: HTMLElement[]): void {
  elements.forEach((element, index) => {
    const current = parent.children[index];
    if (current !== element) parent.insertBefore(element, current ?? null);
  });
}
