import {
  AudioPresets,
  ConnectionState,
  DisconnectReason,
  LocalAudioTrack,
  LocalVideoTrack,
  LogLevel,
  Participant,
  RemoteTrackPublication,
  Room,
  RoomEvent,
  Track,
  VideoQuality,
  setLogLevel,
} from 'livekit-client';
import {
  ApiError,
  answerKnock,
  endRoom,
  join,
  listKnocks,
  muteGuests,
  muteParticipant,
  removeParticipant,
  setRoomLocked,
  type JoinGrant,
  type Knock,
  type KnockList,
} from '../api';
import { describeConnectError, describeEnd, rejoinDelay, shouldRejoin, type Explanation } from '../connection';
import {
  cameraOptions,
  deviceErrorMessage,
  isScreenShareCancelled,
  microphoneOptions,
  supportsAudioOutputSelection,
} from '../devices';
import { append, confirmDialog, h, infoDialog, setText } from '../dom';
import { icon, type IconName } from '../icons';
import {
  CAMERA_PUBLISH,
  SHARE_MODES,
  applyShareMode,
  isShareMode,
  shareCapture,
  sharePublish,
  type DataSaver,
} from '../media';
import { brand } from '../brand';
import { roomUrl } from '../rooms';
import { HAND_TOPIC, Hands, decodeHand, encodeHand, type HandMessage } from '../hands';
import { SHORTCUTS, keysFor, shortcutFor } from '../shortcuts';
import { summarize, type Counters, type SentTrack, type StatEntry } from '../stats';
import { watchMutedSpeech } from '../speech';
import { storage, type DeviceChoices, type DeviceKind } from '../storage';
import { CHAT_TOPIC, SendLimiter, cleanChatText, decodeChat, encodeChat, type ChatMessage } from '../chat';
import { ChatPanel, PeoplePanel, SettingsPanel, type Panel } from './panels';
import { showMessage } from './message';
import { Stage, displayName } from './tiles';

const SOURCE_LABELS: Partial<Record<Track.Source, string>> = {
  [Track.Source.Camera]: 'Camera',
  [Track.Source.Microphone]: 'Microphone',
  [Track.Source.ScreenShare]: 'Screen',
  [Track.Source.ScreenShareAudio]: 'Screen audio',
};

/** Everything the call needs from the lobby. */
export interface CallInit {
  room: string;
  name: string;
  grant: JoinGrant;
  /** The member key, or empty for guests. */
  key: string;
  /** Devices already open from the preview, published as they are. */
  audio: LocalAudioTrack | undefined;
  video: LocalVideoTrack | undefined;
  choices: DeviceChoices;
  cameraOn: boolean;
  micOn: boolean;
}

type ControlState = {
  icon: IconName;
  label: string;
  off?: boolean;
  active?: boolean;
  disabled?: boolean;
  /** For buttons that open a panel: whether it is open. */
  expanded?: boolean;
  /** The keyboard shortcut, shown as a tooltip and told to screen readers. */
  shortcut?: string;
  /** A small count on the button, with what it means for screen readers. */
  badge?: { text: string; label: string; attention?: boolean };
};

const TOAST_MS = 5000;
/** How long a toast with a button stays, so there is time to use it. */
const ACTION_TOAST_MS = 12000;
/** Data-message topic on which the server tells hosts who is asking to join. */
const KNOCKS_TOPIC = 'plaincall.knocks';

// The library logs routine progress to the console, which is noise for users.
setLogLevel(LogLevel.error);

/** Joins the call and runs it until it ends. */
export async function startCall(root: HTMLElement, init: CallInit): Promise<void> {
  const { grant } = init;
  const isMember = grant.role === 'member';
  const choices = init.choices;
  let mirror = storage.getPreferences().mirror;
  let dataSaver = storage.getDataSaver();
  let shareMode = storage.getShareMode();
  let memberBusy = false;
  let leaving = false;
  let ended = false;
  let frame = 0;
  let toastTimer: number | undefined;
  let wakeLock: WakeLockSentinel | undefined;
  const hands = new Hands();
  let knocks: Knock[] = [];
  let knockVersion = -1;
  let switching = false;
  let mutedWatch: { track: LocalAudioTrack; stop: () => void } | undefined;
  let rejoinProof = grant.rejoin;
  let rejoining = false;
  // What to bring back after rejoining: the microphone and camera as they were.
  let micWanted = init.micOn;
  let cameraWanted = init.cameraOn;
  let wasSharing = false;
  // The devices last seen in use, to say when one changes without being asked.
  const inUse: Partial<Record<'microphone' | 'camera', string>> = {};

  const room = new Room({
    // Ask for the layer that matches the viewer's real screen, so text stays sharp.
    adaptiveStream: { pixelDensity: 'screen' },
    dynacast: true,
    stopLocalTrackOnUnpublish: true,
    publishDefaults: { audioPreset: AudioPresets.speech, dtx: true, red: true, ...CAMERA_PUBLISH },
    audioCaptureDefaults: microphoneOptions(choices.audioinput),
    videoCaptureDefaults: cameraOptions(choices.videoinput),
  });
  const local = room.localParticipant;

  // ---- Elements -----------------------------------------------------------

  let pinned: string | undefined;
  const stage = new Stage(
    (identity) => {
      pinned = pinned === identity ? undefined : identity;
      schedule();
    },
    h(
      'section',
      { 'aria-label': 'Waiting for others' },
      h('h2', null, 'Waiting for others to join'),
      h('p', { class: 'muted' }, 'Share this link with the people you want to talk to.'),
      h('p', { class: 'room-link' }, roomUrl(init.room)),
      h('button', { class: 'btn primary', type: 'button', onclick: () => void copyLink() }, icon('copy', 16), 'Copy link'),
    ),
  );
  const audioSink = h('div', { hidden: true });
  // Tells screen reader users who comes and goes, which they cannot see.
  const announcer = h('div', { class: 'visually-hidden', role: 'status', 'aria-live': 'polite' });
  const connectionBanner = h('div', { class: 'banner', role: 'status' }, 'Connecting…');
  const audioBanner = h(
    'button',
    { class: 'banner action', type: 'button', hidden: true, onclick: () => void room.startAudio() },
    'Sound is blocked by your browser. Click to turn it on.',
  );
  const toastEl = h('div', { class: 'toast', role: 'status', 'aria-live': 'polite', hidden: true });

  const lockBadge = h('span', { class: 'chip warn', hidden: true }, icon('lock', 13), 'Locked');
  const saverBadge = h('span', { class: 'chip', hidden: true });
  // While sharing, the sharer says what the share is for, and can change it.
  const shareModeSelect = h(
    'select',
    { class: 'input compact', 'aria-label': 'Optimize share for' },
    ...SHARE_MODES.map((mode) => h('option', { value: mode.id }, mode.label)),
  );
  shareModeSelect.value = shareMode;
  shareModeSelect.addEventListener('change', () => void changeShareMode());
  const shareModeField = h('label', { class: 'share-mode', hidden: true }, h('span', { class: 'muted small' }, 'Sharing'), shareModeSelect);
  const copyButton = h('button', { class: 'btn compact', type: 'button', onclick: () => void copyLink() }, icon('copy', 16), 'Copy link');

  const micButton = control();
  const cameraButton = control();
  const shareButton = control();
  const handButton = control();
  const chatButton = control();
  const peopleButton = control();
  const settingsButton = control();
  const leaveButton = control('leave');
  leaveButton.classList.add('leave');
  const canShare = typeof navigator.mediaDevices.getDisplayMedia === 'function';
  shareButton.hidden = !canShare;

  const people = new PeoplePanel(
    isMember,
    {
      answer: (knock, admit) => void answer(knock, admit),
      remove: (participant) => void removeFromCall(participant),
      mute: (participant) => void muteInCall(participant),
      lowerHand: (participant) => void sendHand({ raised: false, identity: participant.identity }),
      muteGuests: () => void muteEveryGuest(),
      toggleLock: () => void toggleLock(),
      end: () => void endForEveryone(),
    },
    () => openPanel(null),
  );
  const settings = new SettingsPanel(
    {
      device: (kind, deviceId) => void switchDevice(kind, deviceId),
      mirror: (on) => {
        mirror = on;
        storage.setPreferences({ ...storage.getPreferences(), mirror });
        schedule();
      },
      dataSaver: (level) => void setDataSaver(level),
    },
    mirror,
    dataSaver,
    () => openPanel(null),
  );
  const sendLimit = new SendLimiter();
  let unread = 0;
  // Until the lobby's microphone and camera are published, their state is
  // unknown here, and a toggle would turn them the wrong way.
  let mediaReady = false;
  let messageCount = 0;
  const chat = new ChatPanel(sendChat, () => openPanel(null));
  const panels: Record<'people' | 'settings' | 'chat', Panel> = { people: people.panel, settings: settings.panel, chat: chat.panel };

  root.replaceChildren(
    h(
      'div',
      { class: 'call' },
      h(
        'header',
        { class: 'topbar' },
        h('span', { class: 'room-title' }, init.room),
        lockBadge,
        saverBadge,
        h('span', { class: 'spacer' }),
        shareModeField,
        copyButton,
      ),
      h('div', { class: 'call-body' }, stage.el, chat.panel.el, people.panel.el, settings.panel.el),
      connectionBanner,
      audioBanner,
      toastEl,
      h('footer', { class: 'controls' }, micButton, cameraButton, shareButton, handButton, chatButton, peopleButton, settingsButton, leaveButton),
      audioSink,
      announcer,
    ),
  );
  document.title = `${init.room} · ${brand().name}`;

  // ---- Rendering ----------------------------------------------------------

  /** Redraws on the next animation frame, however many events arrive before it. */
  function schedule(): void {
    if (ended || frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      render();
    });
  }

  function isLocked(): boolean {
    try {
      const metadata: unknown = JSON.parse(room.metadata || '{}');
      return typeof metadata === 'object' && metadata !== null && (metadata as { locked?: unknown }).locked === true;
    } catch {
      return false;
    }
  }

  function render(): void {
    if (pinned && pinned !== local.identity && !room.remoteParticipants.has(pinned)) pinned = undefined; // they left
    hands.keepOnly(new Set([local.identity, ...room.remoteParticipants.keys()]));
    stage.update(room, { mirrorSelf: mirror, pinned, hands });
    const locked = isLocked();
    lockBadge.hidden = !locked;
    saverBadge.hidden = dataSaver === 'off';
    setText(saverBadge, dataSaver === 'audio' ? 'Audio only' : 'Data saver');
    people.update(room, locked, memberBusy, knocks, hands);
    watchWhileMuted();
    noticeDeviceChange('microphone', Track.Source.Microphone);
    noticeDeviceChange('camera', Track.Source.Camera);

    const micOn = local.isMicrophoneEnabled;
    const cameraOn = local.isCameraEnabled;
    const sharing = local.isScreenShareEnabled;
    if (room.state === ConnectionState.Connected) {
      micWanted = micOn;
      cameraWanted = cameraOn;
      wasSharing = sharing;
    }
    setControl(micButton, {
      icon: micOn ? 'mic' : 'micOff',
      label: micOn ? 'Mute' : 'Unmute',
      off: !micOn,
      disabled: !mediaReady,
      shortcut: keysFor('microphone'),
    });
    setControl(cameraButton, {
      icon: cameraOn ? 'video' : 'videoOff',
      label: cameraOn ? 'Stop video' : 'Start video',
      off: !cameraOn,
      disabled: !mediaReady || dataSaver === 'audio',
      shortcut: keysFor('camera'),
    });
    setControl(shareButton, {
      icon: sharing ? 'monitorOff' : 'monitorUp',
      label: sharing ? 'Stop sharing' : 'Share',
      active: sharing,
    });
    shareModeField.hidden = !sharing;
    const handUp = hands.has(local.identity);
    setControl(handButton, { icon: 'hand', label: handUp ? 'Lower hand' : 'Raise hand', active: handUp, shortcut: keysFor('hand') });
    setControl(chatButton, {
      icon: 'message',
      label: 'Chat',
      active: chat.panel.open,
      expanded: chat.panel.open,
      shortcut: keysFor('chat'),
      badge: unread > 0 ? { text: unread > 9 ? '9+' : String(unread), label: `${unread} unread` } : undefined,
    });
    const everyone = room.remoteParticipants.size + 1;
    setControl(peopleButton, {
      icon: 'users',
      label: 'People',
      active: people.panel.open,
      expanded: people.panel.open,
      shortcut: keysFor('people'),
      badge:
        knocks.length > 0
          ? { text: String(knocks.length), label: `${knocks.length} asking to join`, attention: true }
          : { text: String(everyone), label: `${everyone} in the call` },
    });
    setControl(settingsButton, { icon: 'settings', label: 'Settings', active: settings.panel.open, expanded: settings.panel.open });
    setControl(leaveButton, { icon: 'phoneOff', label: 'Leave' });
  }

  const panelButtons = { people: peopleButton, settings: settingsButton, chat: chatButton };

  function openPanel(which: 'people' | 'settings' | 'chat' | null): void {
    for (const [name, panel] of Object.entries(panels) as [keyof typeof panels, Panel][]) {
      const open = name === which && !panel.open;
      // Closing the panel that holds focus hands it back to the panel's button.
      if (!open && panel.open && panel.el.contains(document.activeElement)) panelButtons[name].focus();
      panel.open = open;
    }
    if (settings.panel.open) {
      void settings.refresh(room);
      startStats();
    }
    if (chat.panel.open) {
      unread = 0;
      chat.focus();
    }
    render();
  }

  function toast(text: string, kind: 'info' | 'error' = 'info', action?: { label: string; run: () => void }): void {
    toastEl.replaceChildren();
    append(toastEl, [
      h('span', null, text),
      action
        ? h(
            'button',
            {
              class: 'btn compact primary',
              type: 'button',
              onclick: () => {
                toastEl.hidden = true;
                action.run();
              },
            },
            action.label,
          )
        : null,
    ]);
    toastEl.className = `toast ${kind}`;
    toastEl.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => (toastEl.hidden = true), action ? ACTION_TOAST_MS : TOAST_MS);
  }

  // ---- Everyone's actions -------------------------------------------------

  async function attempt(action: () => Promise<unknown>, failure: (error: unknown) => string): Promise<void> {
    try {
      await action();
    } catch (error) {
      toast(failure(error), 'error');
    } finally {
      schedule();
    }
  }

  const toggleMicrophone = (): Promise<void> =>
    attempt(
      () => local.setMicrophoneEnabled(!local.isMicrophoneEnabled, microphoneOptions(choices.audioinput)),
      (error) => deviceErrorMessage(error, 'microphone'),
    );

  const toggleCamera = (): Promise<void> =>
    attempt(async () => {
      const current = local.getTrackPublication(Track.Source.Camera)?.track;
      if (current) {
        // Unpublishing stops the camera, so its light goes off.
        await local.unpublishTrack(current, true);
      } else {
        await local.setCameraEnabled(true, cameraOptions(room.getActiveDevice('videoinput') ?? choices.videoinput));
      }
    }, (error) => deviceErrorMessage(error, 'camera'));

  const toggleShare = (): Promise<void> =>
    attempt(
      () =>
        local.isScreenShareEnabled
          ? local.setScreenShareEnabled(false)
          : local.setScreenShareEnabled(true, shareCapture(shareMode), sharePublish(shareMode)),
      (error) => (isScreenShareCancelled(error) ? '' : deviceErrorMessage(error, 'screen')),
    );

  /** Switches the share between text and motion, live if one is going out. */
  async function changeShareMode(): Promise<void> {
    if (!isShareMode(shareModeSelect.value)) return;
    shareMode = shareModeSelect.value;
    storage.setShareMode(shareMode);
    const track = local.getTrackPublication(Track.Source.ScreenShare)?.track;
    if (track instanceof LocalVideoTrack) {
      await applyShareMode(track, shareMode).catch(() => toast('The share could not be switched.', 'error'));
    }
  }

  async function switchDevice(kind: DeviceKind, deviceId: string): Promise<void> {
    choices[kind] = deviceId;
    storage.setDevices(choices);
    switching = true;
    await attempt(
      async () => {
        if (!(await room.switchActiveDevice(kind, deviceId, true))) throw new Error('switch failed');
      },
      () => 'Could not switch to that device.',
    );
    // The redraw after the switch records the new device as chosen, not as a surprise.
    requestAnimationFrame(() => {
      if (!ended) render();
      switching = false;
    });
    void settings.refresh(room);
  }

  /**
   * Applies the viewer's data saver. Audio only turns the camera off and stops
   * receiving video. Smaller video asks for other people's cameras at their
   * smallest size, and leaves screen shares sharp.
   */
  async function setDataSaver(level: DataSaver): Promise<void> {
    dataSaver = level;
    storage.setDataSaver(level);
    if (level === 'audio') {
      const current = local.getTrackPublication(Track.Source.Camera)?.track;
      if (current) await attempt(() => local.unpublishTrack(current, true), () => 'Could not turn the camera off.');
    }
    for (const participant of room.remoteParticipants.values()) {
      participant.videoTrackPublications.forEach(applyDataSaver);
    }
    schedule();
  }

  function applyDataSaver(publication: RemoteTrackPublication): void {
    if (publication.kind !== Track.Kind.Video) return;
    publication.setSubscribed(dataSaver !== 'audio');
    if (publication.isSubscribed && publication.source === Track.Source.Camera) {
      publication.setVideoQuality(dataSaver === 'low' ? VideoQuality.LOW : VideoQuality.HIGH);
    }
  }

  /**
   * Says when the microphone or camera in use changes on its own, as when one
   * is unplugged and LiveKit falls back to another.
   */
  function noticeDeviceChange(what: 'microphone' | 'camera', source: Track.Source): void {
    const track = local.getTrackPublication(source)?.track?.mediaStreamTrack;
    if (!track || track.readyState !== 'live' || !track.label) return;
    const before = inUse[what];
    inUse[what] = track.label;
    if (before && before !== track.label && !switching) toast(`Your ${what} changed to ${track.label}.`);
  }

  /** While the microphone is muted, listens for speech, to say that nobody hears it. */
  function watchWhileMuted(): void {
    const track = local.getTrackPublication(Track.Source.Microphone)?.track;
    const muted = track instanceof LocalAudioTrack && !local.isMicrophoneEnabled ? track : undefined;
    if (mutedWatch?.track === muted) return;
    stopMutedWatch();
    if (!muted) return;
    try {
      mutedWatch = {
        track: muted,
        stop: watchMutedSpeech(muted, () => toast('You are muted.', 'info', { label: 'Unmute', run: () => void toggleMicrophone() })),
      };
    } catch {
      // No Web Audio here. The hint is a convenience; the call works without it.
    }
  }

  function stopMutedWatch(): void {
    mutedWatch?.stop();
    mutedWatch = undefined;
  }

  // ---- Raised hands -------------------------------------------------------

  async function toggleHand(): Promise<void> {
    await sendHand({ raised: !hands.has(local.identity) });
  }

  /** Tells the room about a hand, this person's own or, for a host, someone else's. */
  async function sendHand(message: HandMessage, to?: string[]): Promise<void> {
    try {
      await local.publishData(encodeHand(message), { reliable: true, topic: HAND_TOPIC, destinationIdentities: to });
    } catch {
      toast('Your hand could not be shown to the others.', 'error');
      return;
    }
    if (!to) receiveHand(message, local);
  }

  function receiveHand(message: HandMessage, from: Participant): void {
    const changed = hands.apply(message, { identity: from.identity, host: from.attributes['role'] === 'member' });
    if (!changed) return;
    const who = changed === local.identity ? undefined : room.remoteParticipants.get(changed);
    if (message.raised && who) {
      announce(`${displayName(who)} raised a hand`);
      if (isMember) toast(`${displayName(who)} raised a hand.`);
    } else if (!message.raised && changed === local.identity && from !== local) {
      toast('A host lowered your hand.');
    }
    schedule();
  }

  async function copyLink(): Promise<void> {
    const url = roomUrl(init.room);
    try {
      await navigator.clipboard.writeText(url);
      toast('Link copied.');
    } catch {
      toast(url);
    }
  }

  /** Sends a chat message to everyone. Returns true when it went out. */
  async function sendChat(raw: string): Promise<boolean> {
    const text = cleanChatText(raw);
    if (text === null) return false;
    if (!sendLimit.allow()) {
      toast('You are sending messages too fast. Wait a moment.', 'error');
      return false;
    }
    try {
      await local.publishData(encodeChat(text), { reliable: true, topic: CHAT_TOPIC });
    } catch {
      toast('The message could not be sent.', 'error');
      return false;
    }
    chat.add(message(local, text, true));
    return true;
  }

  function message(from: Participant, text: string, mine: boolean): ChatMessage {
    return { id: ++messageCount, from: from.identity, name: displayName(from), text, at: new Date(), mine };
  }

  // ---- Member actions -----------------------------------------------------

  async function asMember(action: () => Promise<void>): Promise<void> {
    memberBusy = true;
    schedule();
    try {
      await action();
    } catch (error) {
      toast(error instanceof ApiError ? error.message : 'That did not work. Try again.', 'error');
    } finally {
      memberBusy = false;
      schedule();
    }
  }

  async function removeFromCall(participant: Participant): Promise<void> {
    const name = displayName(participant);
    const confirmed = await confirmDialog({
      title: `Remove ${name}?`,
      message: 'They will be disconnected. They can come back unless you lock the room.',
      confirmLabel: 'Remove',
    });
    if (!confirmed) return;
    await asMember(async () => {
      await removeParticipant(init.room, participant.identity, init.key);
      toast(`${name} was removed.`);
    });
  }

  async function muteInCall(participant: Participant): Promise<void> {
    const name = displayName(participant);
    await asMember(async () => {
      await muteParticipant(init.room, participant.identity, init.key);
      toast(`${name} was muted.`);
    });
  }

  const muteEveryGuest = (): Promise<void> =>
    asMember(async () => {
      const { muted } = await muteGuests(init.room, init.key);
      toast(muted === 0 ? 'Every guest is already muted.' : muted === 1 ? '1 guest was muted.' : `${muted} guests were muted.`);
    });

  const toggleLock = (): Promise<void> => asMember(() => setRoomLocked(init.room, !isLocked(), init.key));

  /** Takes a newer list of people asking to join, and points out newcomers. */
  function showKnocks(list: KnockList): void {
    if (list.version <= knockVersion) return;
    knockVersion = list.version;
    const known = new Set(knocks.map((k) => k.id));
    const arrived = list.knocks.filter((k) => !known.has(k.id));
    knocks = list.knocks;
    const first = arrived[0];
    if (first && !people.panel.open) {
      const others = arrived.length - 1;
      toast(others > 0 ? `${first.name} and ${others} more are asking to join.` : `${first.name} is asking to join.`, 'info', {
        label: 'Review',
        run: () => openPanel('people'),
      });
    }
    schedule();
  }

  async function answer(knock: Knock, admit: boolean): Promise<void> {
    // Take the request off the list now; the server's next list confirms it.
    knocks = knocks.filter((k) => k.id !== knock.id);
    schedule();
    try {
      await answerKnock(init.room, knock.id, admit, init.key);
    } catch (error) {
      toast(error instanceof ApiError ? error.message : 'That did not work. Try again.', 'error');
    }
  }

  async function endForEveryone(): Promise<void> {
    const confirmed = await confirmDialog({
      title: 'End the call for everyone?',
      message: 'Everyone will be disconnected. Guests cannot rejoin until a host does.',
      confirmLabel: 'End call',
    });
    if (confirmed) await asMember(() => endRoom(init.room, init.key));
  }

  // ---- Events -------------------------------------------------------------

  micButton.addEventListener('click', () => void toggleMicrophone());
  cameraButton.addEventListener('click', () => void toggleCamera());
  shareButton.addEventListener('click', () => void toggleShare());
  handButton.addEventListener('click', () => void toggleHand());
  chatButton.addEventListener('click', () => openPanel('chat'));
  peopleButton.addEventListener('click', () => openPanel('people'));
  settingsButton.addEventListener('click', () => openPanel('settings'));
  leaveButton.addEventListener('click', () => {
    leaving = true;
    if (rejoining) finish(describeEnd(DisconnectReason.CLIENT_INITIATED));
    else void room.disconnect();
  });

  // Hold Space to talk: the microphone opens while the key is down.
  let talking = false;
  const stopTalking = (): void => {
    if (!talking) return;
    talking = false;
    void local.setMicrophoneEnabled(false).finally(schedule);
  };
  document.addEventListener('keydown', (event) => {
    if (ended || document.querySelector('dialog[open]')) return;
    if (event.key === 'Escape') {
      openPanel(null);
      return;
    }
    const action = shortcutFor({
      key: event.key,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      altKey: event.altKey,
      repeat: event.repeat,
      target: event.target instanceof HTMLElement ? event.target : null,
    });
    if (!action) return;
    event.preventDefault();
    switch (action) {
      case 'microphone':
        if (!micButton.disabled) void toggleMicrophone();
        break;
      case 'camera':
        if (!cameraButton.disabled) void toggleCamera();
        break;
      case 'hand':
        void toggleHand();
        break;
      case 'chat':
      case 'people':
        openPanel(action);
        break;
      case 'help':
        showShortcuts();
        break;
      case 'talk':
        if (!talking && !local.isMicrophoneEnabled && local.getTrackPublication(Track.Source.Microphone)) {
          talking = true;
          void attempt(() => local.setMicrophoneEnabled(true), (error) => deviceErrorMessage(error, 'microphone'));
        }
        break;
    }
  });
  document.addEventListener('keyup', (event) => {
    if (event.key === ' ') stopTalking();
  });
  window.addEventListener('blur', stopTalking);

  function showShortcuts(): void {
    infoDialog(
      'Keyboard shortcuts',
      h(
        'dl',
        { class: 'shortcuts' },
        ...SHORTCUTS.flatMap((s) => [h('dt', null, h('kbd', null, s.keys)), h('dd', null, s.label)]),
      ),
    );
  }

  const redraw = (): void => schedule();
  room
    .on(RoomEvent.ParticipantConnected, (participant: Participant) => {
      announce(`${displayName(participant)} joined`);
      // Newcomers learn about hands already up from their owners.
      if (hands.has(local.identity)) void sendHand({ raised: true }, [participant.identity]);
      schedule();
    })
    .on(RoomEvent.ParticipantDisconnected, (participant: Participant) => {
      announce(`${displayName(participant)} left`);
      schedule();
    })
    .on(RoomEvent.ParticipantNameChanged, redraw)
    .on(RoomEvent.ParticipantAttributesChanged, redraw)
    .on(RoomEvent.TrackPublished, (publication: RemoteTrackPublication) => {
      if (dataSaver === 'audio' && publication.kind === Track.Kind.Video) publication.setSubscribed(false);
      schedule();
    })
    .on(RoomEvent.TrackUnpublished, redraw)
    .on(RoomEvent.TrackSubscribed, (track, publication: RemoteTrackPublication) => {
      if (track.kind === Track.Kind.Audio) audioSink.append(track.attach());
      else applyDataSaver(publication);
      schedule();
    })
    .on(RoomEvent.TrackUnsubscribed, (track) => {
      track.detach().forEach((element) => element.remove());
      schedule();
    })
    .on(RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
      // Join requests come from the server itself, which no participant can pose as.
      if (topic === KNOCKS_TOPIC && !participant && isMember) {
        const list = parseKnocks(payload);
        if (list) showKnocks(list);
        return;
      }
      // Only messages from a person in the room count. LiveKit sets who sent it.
      if (!participant) return;
      if (topic === HAND_TOPIC) {
        const hand = decodeHand(payload);
        if (hand) receiveHand(hand, participant);
        return;
      }
      if (topic !== CHAT_TOPIC) return;
      const text = decodeChat(payload);
      if (text === null) return;
      chat.add(message(participant, text, false));
      if (!chat.panel.open) unread++;
      schedule();
    })
    .on(RoomEvent.TrackMuted, redraw)
    .on(RoomEvent.TrackUnmuted, redraw)
    .on(RoomEvent.LocalTrackPublished, redraw)
    .on(RoomEvent.LocalTrackUnpublished, redraw)
    .on(RoomEvent.ActiveSpeakersChanged, redraw)
    .on(RoomEvent.ConnectionQualityChanged, redraw)
    .on(RoomEvent.RoomMetadataChanged, redraw)
    .on(RoomEvent.MediaDevicesChanged, () => {
      if (settings.panel.open) void settings.refresh(room);
    })
    .on(RoomEvent.ConnectionStateChanged, (state) => {
      if (state === ConnectionState.Connecting) {
        showConnection('Connecting…', false);
      } else if (state === ConnectionState.Reconnecting || state === ConnectionState.SignalReconnecting || rejoining) {
        showConnection('Connection lost. Reconnecting…', true);
      } else {
        connectionBanner.hidden = true;
      }
    })
    .on(RoomEvent.AudioPlaybackStatusChanged, () => {
      audioBanner.hidden = room.canPlaybackAudio;
    })
    .on(RoomEvent.Disconnected, (reason) => {
      if (rejoining) return;
      if (!leaving && shouldRejoin(reason)) void rejoin(reason);
      else finish(describeEnd(reason));
    });

  function announce(text: string): void {
    // A new node each time, so a repeated message is read again.
    announcer.replaceChildren(h('p', null, text));
  }

  function showConnection(text: string, trouble: boolean): void {
    setText(connectionBanner, text);
    connectionBanner.className = trouble ? 'banner warn' : 'banner';
    connectionBanner.hidden = false;
  }

  function finish(ending: Explanation): void {
    if (ended) return;
    ended = true;
    rejoining = false;
    stopMutedWatch();
    window.clearTimeout(statsTimer);
    cancelAnimationFrame(frame);
    window.clearTimeout(toastTimer);
    window.removeEventListener('online', wakeRejoin);
    stage.destroy();
    releaseWakeLock();
    document.title = brand().name;
    showMessage(root, { ...ending, action: { label: 'Rejoin', onClick: () => window.location.reload() }, home: true });
  }

  // ---- Connection details -------------------------------------------------

  // Measured every two seconds, and only while Settings is open.
  let statsTimer = 0;
  const statsCounters: Counters = new Map();

  function startStats(): void {
    window.clearTimeout(statsTimer);
    statsCounters.clear();
    settings.showConnection(undefined);
    void measure();
  }

  async function measure(): Promise<void> {
    if (ended || !settings.panel.open) return;
    const entries = async (track: Track | undefined): Promise<StatEntry[]> => {
      const report = await track?.getRTCStatsReport().catch(() => undefined);
      return report ? ([...report.values()] as StatEntry[]) : [];
    };
    const sent: SentTrack[] = await Promise.all(
      [...local.trackPublications.values()]
        .filter((publication) => publication.track && !publication.isMuted)
        .map(async (publication) => ({ label: SOURCE_LABELS[publication.source] ?? 'Media', entries: await entries(publication.track) })),
    );
    const received = await Promise.all(
      [...room.remoteParticipants.values()].flatMap((participant) =>
        [...participant.trackPublications.values()].filter((p) => p.isSubscribed).map((p) => entries(p.track)),
      ),
    );
    if (ended || !settings.panel.open) return;
    settings.showConnection(summarize(sent, received, statsCounters));
    statsTimer = window.setTimeout(() => void measure(), 2000);
  }

  // ---- Rejoining ----------------------------------------------------------

  /** How long to keep trying after the connection broke for good. */
  const REJOIN_GIVE_UP_MS = 5 * 60_000;
  let wakeRejoin = (): void => {};

  /**
   * Joins again as the same participant after LiveKit gave up on resuming
   * the connection, with the microphone and camera as they were. It keeps
   * trying while the network or the server is away, and stops when the
   * server refuses: then the call is over for this person.
   */
  async function rejoin(reason?: DisconnectReason): Promise<void> {
    rejoining = true;
    stopMutedWatch();
    showConnection('Connection lost. Reconnecting…', true);
    const started = Date.now();
    for (let attempt = 1; rejoining; attempt++) {
      try {
        const next = await join({ room: init.room, name: init.name, key: init.key || undefined, rejoin: rejoinProof });
        if (!rejoining) return;
        rejoinProof = next.rejoin;
        await room.connect(next.url, next.token);
        if (!rejoining) return;
        rejoining = false;
        await restoreMedia();
        if (isMember) void listKnocks(init.room, init.key).then(showKnocks).catch(() => undefined);
        if (hands.has(local.identity)) void sendHand({ raised: true });
        schedule();
        return;
      } catch (error) {
        if (!rejoining) return;
        const ending = rejoinFailure(error);
        if (ending) {
          finish(ending);
          return;
        }
      }
      if (Date.now() - started > REJOIN_GIVE_UP_MS) {
        finish(describeEnd(reason));
        return;
      }
      showConnection('Connection lost. Reconnecting…', true);
      await pause(rejoinDelay(attempt));
    }
  }

  /** Waits before the next attempt, or until the network is back. */
  function pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        window.clearTimeout(timer);
        window.removeEventListener('online', wakeRejoin);
        resolve();
      };
      const timer = window.setTimeout(done, ms);
      wakeRejoin = done;
      window.addEventListener('online', wakeRejoin);
    });
  }

  /** The ending to show when an attempt to rejoin was refused, or nothing to try again. */
  function rejoinFailure(error: unknown): Explanation | undefined {
    if (error instanceof ApiError) {
      // Unreachable, busy or failing: the network or the server is away.
      if (error.status === 0 || error.status === 429 || error.status >= 500) return undefined;
      if (error.code === 'waiting_for_host' || error.code === 'knocking') {
        return { title: 'Connection lost', message: 'While you were away the room changed. Rejoin to ask to come back in.' };
      }
      return { title: 'Connection lost', message: error.message };
    }
    const ending = describeConnectError(error);
    return ending.title === 'Could not reach the call server' ? undefined : ending;
  }

  /** Brings the microphone and camera back after rejoining. A screen share needs the person to pick it again. */
  async function restoreMedia(): Promise<void> {
    await local.setMicrophoneEnabled(micWanted, microphoneOptions(choices.audioinput)).catch(() => undefined);
    if (cameraWanted && dataSaver !== 'audio') {
      await local
        .setCameraEnabled(true, cameraOptions(choices.videoinput))
        .catch((error: unknown) => toast(deviceErrorMessage(error, 'camera'), 'error'));
    }
    if (wasSharing) toast('You are back in the call. Share your screen again to keep presenting.');
  }

  // ---- Start --------------------------------------------------------------

  try {
    await room.connect(grant.url, grant.token);
    storage.addRecentRoom(init.room);
  } catch (error) {
    init.audio?.stop();
    init.video?.stop();
    if (leaving) {
      finish(describeEnd(DisconnectReason.CLIENT_INITIATED));
      return;
    }
    ended = true;
    stage.destroy();
    showMessage(root, {
      ...describeConnectError(error),
      action: { label: 'Try again', onClick: () => window.location.reload() },
      home: true,
    });
    return;
  }
  if (isMember) {
    void listKnocks(init.room, init.key)
      .then(showKnocks)
      .catch(() => undefined);
  }

  // The lock is dropped whenever the page is hidden, so ask for it again.
  document.addEventListener('visibilitychange', keepAwake);
  void keepAwake();
  await publishPreviewTracks();
  mediaReady = true;
  if (choices.audiooutput && supportsAudioOutputSelection()) {
    await room.switchActiveDevice('audiooutput', choices.audiooutput).catch(() => false);
  }
  await room.startAudio().catch(() => {
    audioBanner.hidden = false;
  });
  render();
  void settings.refresh(room); // so the device pickers are ready when opened

  /** Publishes the microphone and camera that were open in the lobby. */
  async function publishPreviewTracks(): Promise<void> {
    if (init.audio) {
      await local
        .publishTrack(init.audio, { source: Track.Source.Microphone })
        .catch((error) => toast(deviceErrorMessage(error, 'microphone'), 'error'));
    }
    if (init.video && dataSaver === 'audio') {
      init.video.stop();
    } else if (init.video) {
      await local
        .publishTrack(init.video, { source: Track.Source.Camera })
        .catch((error) => toast(deviceErrorMessage(error, 'camera'), 'error'));
    }
  }

  // ---- Keeping the screen on ----------------------------------------------

  async function keepAwake(): Promise<void> {
    if (ended || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
    } catch {
      // Not permitted, for example on low battery. The call works without it.
    }
  }

  function releaseWakeLock(): void {
    document.removeEventListener('visibilitychange', keepAwake);
    void wakeLock?.release().catch(() => undefined);
  }
}

function control(kind: 'default' | 'leave' = 'default'): HTMLButtonElement {
  return h('button', { class: `control ${kind === 'leave' ? 'leave' : ''}`.trim(), type: 'button' });
}

const shownControls = new WeakMap<HTMLButtonElement, string>();

/** Shows a control's state, touching the button only when the state changed. */
function setControl(button: HTMLButtonElement, state: ControlState): void {
  const key = JSON.stringify(state);
  if (shownControls.get(button) === key) return;
  shownControls.set(button, key);
  const { badge } = state;
  button.replaceChildren();
  // The name comes from the content: the visible label, then what the
  // badge means, so speech matches what sighted people read.
  append(button, [
    icon(state.icon, 22),
    h('span', { class: 'control-label' }, state.label),
    badge ? h('span', { class: 'visually-hidden' }, `, ${badge.label}`) : null,
    badge ? h('span', { class: badge.attention ? 'count attention' : 'count', 'aria-hidden': 'true' }, badge.text) : null,
  ]);
  button.classList.toggle('off', state.off === true);
  button.classList.toggle('active', state.active === true);
  button.disabled = state.disabled === true;
  button.title = state.shortcut ? `${state.label} (${state.shortcut})` : state.label;
  if (state.shortcut) button.setAttribute('aria-keyshortcuts', state.shortcut);
  if (state.expanded === undefined) button.removeAttribute('aria-expanded');
  else button.setAttribute('aria-expanded', String(state.expanded));
}

/** Reads the server's list of people asking to join. */
function parseKnocks(payload: Uint8Array): KnockList | null {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(payload)) as Partial<KnockList>;
    if (typeof parsed.version !== 'number' || !Array.isArray(parsed.knocks)) return null;
    const knocks = parsed.knocks.filter(
      (k): k is Knock => typeof k === 'object' && k !== null && typeof k.id === 'string' && typeof k.name === 'string',
    );
    return { version: parsed.version, knocks };
  } catch {
    return null;
  }
}
