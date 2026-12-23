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
  endRoom,
  isPassing,
  join,
  muteGuests,
  muteParticipant,
  removeParticipant,
  setRoomLocked,
  type JoinGrant,
  type Knock,
} from '../api';
import { describeConnectError, describeEnd, rejoinDelay, shouldRejoin, type Explanation } from '../connection';
import {
  cameraOptions,
  deviceErrorMessage,
  isScreenShareCancelled,
  microphoneOptions,
  supportsAudioOutputSelection,
} from '../devices';
import { closeDialogs, confirmDialog, h, infoDialog, setText } from '../dom';
import { icon } from '../icons';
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
import { playChime } from '../chime';
import { roomUrl } from '../rooms';
import { HAND_TOPIC, Hands, MAX_ENCODED_HAND, decodeHand, encodeHand, type HandMessage } from '../hands';
import { onMessage, sendMessage } from '../messages';
import { JoinRequests } from '../joinRequests';
import { measureConnection } from '../connectionStats';
import { keepScreenOn } from '../screen';
import { SHORTCUTS, keysFor, shortcutFor } from '../shortcuts';
import { MutedSpeechWatch } from '../speech';
import { storage, type DeviceChoices, type DeviceKind } from '../storage';
import { CHAT_TOPIC, MAX_ENCODED_CHAT, SendLimiter, cleanChatText, decodeChat, encodeChat, type ChatMessage } from '../chat';
import { ChatPanel, PeoplePanel, SettingsPanel, type Panel } from './panels';
import { control, setControl } from './controls';
import { showMessage } from './message';
import { Stage, displayName } from './tiles';
import { Toast } from './toast';

/** Everything the call needs from the lobby. */
export interface CallInit {
  room: string;
  name: string;
  grant: JoinGrant;
  /** The member key, or empty for guests. */
  key: string;
  /** Devices open from the preview, or still opening, published as they are. */
  audio: Promise<LocalAudioTrack | undefined>;
  video: Promise<LocalVideoTrack | undefined>;
  choices: DeviceChoices;
  cameraOn: boolean;
  micOn: boolean;
  /** Whether the person had to wait to get in, and may be looking elsewhere by now. */
  waited: boolean;
}

/** Data-message topic on which the server tells hosts that the join requests changed. */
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
  // Until the first connection succeeds there is no call to come back to.
  let joined = false;
  let ended = false;
  // Aborted when the call is over, taking this page's listeners with it.
  const over = new AbortController();
  let frame = 0;
  const hands = new Hands();
  let switching = false;
  const mutedSpeech = new MutedSpeechWatch(() =>
    toast('You are muted.', 'info', { label: 'Unmute', run: () => void toggleMicrophone() }),
  );
  let rejoinProof = grant.rejoin;
  let rejoining = false;
  let restoring = false; // rejoining, or bringing the devices back after it
  // What to bring back after rejoining: the microphone and camera as they were.
  let micWanted = init.micOn;
  let cameraWanted = init.cameraOn;
  let wasSharing = false;
  // The devices last seen in use, to say when one changes without being asked.
  const inUse: Partial<Record<'microphone' | 'camera', string>> = {};

  const room = new Room({
    // The library would hang up before the browser asks whether to leave. This
    // page does it once it really goes away.
    disconnectOnPageLeave: false,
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
  const toasts = new Toast();
  const toast = toasts.show.bind(toasts);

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
      answer: (knock, admit) => void requests.answer(knock, admit),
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
      sounds: (on) => storage.setPreferences({ ...storage.getPreferences(), sounds: on }),
      dataSaver: (level) => void setDataSaver(level),
      shortcuts: showShortcuts,
    },
    mirror,
    storage.getPreferences().sounds,
    dataSaver,
    () => openPanel(null),
  );
  const requests = new JoinRequests(
    init.room,
    init.key,
    {
      changed: (arrived) => {
        pointOut(arrived);
        // Redraws wait while the tab is hidden, which is when its title matters.
        showTitle(requests.pending.length);
        schedule();
      },
      failed: (error) => toast(memberFailure(error), 'error'),
    },
    over.signal,
  );
  const sendLimit = new SendLimiter();
  let unread = 0;
  // Until a device from the lobby is published, or brought back after
  // rejoining, its state is unknown here, and a toggle would turn it the wrong
  // way. One may take long, waiting for permission, so each has its own.
  const ready = { microphone: false, camera: false };
  let measuring = new AbortController();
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
      toasts.el,
      h('footer', { class: 'controls' }, micButton, cameraButton, shareButton, handButton, chatButton, peopleButton, settingsButton, leaveButton),
      audioSink,
      announcer,
    ),
  );
  // ---- Rendering ----------------------------------------------------------

  /** Redraws on the next animation frame, however many events arrive before it. */
  function schedule(): void {
    if (ended || frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      render();
    });
  }

  /** Chimes for something worth coming back to this tab for, unless the person turned sounds off. */
  function chime(): void {
    if (storage.getPreferences().sounds) void playChime(room.getActiveDevice('audiooutput')).catch(() => undefined);
  }

  // Someone let in while looking at another tab finds it by its title.
  let unseen = false;

  /** The tab's title says what needs attention, for people looking at another one. */
  function showTitle(asking: number): void {
    const news = asking > 0 ? `(${asking}) Asking to join · ` : unseen ? 'You are in · ' : '';
    const title = `${news}${init.room} · ${brand().name}`;
    if (document.title !== title) document.title = title;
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
    stage.update(room, { mirrorSelf: mirror, pinned, connected: joined && !rejoining, hands });
    const locked = isLocked();
    lockBadge.hidden = !locked;
    saverBadge.hidden = dataSaver === 'off';
    setText(saverBadge, dataSaver === 'audio' ? 'Audio only' : 'Data saver');
    const asking = requests.pending;
    people.update(room, locked, memberBusy, asking, hands);
    showTitle(asking.length);
    // The empty stage offers the link already.
    copyButton.hidden = stage.inviting;
    const microphone = local.getTrackPublication(Track.Source.Microphone)?.track;
    mutedSpeech.watch(microphone instanceof LocalAudioTrack && !local.isMicrophoneEnabled ? microphone : undefined);
    noticeDeviceChange('microphone', Track.Source.Microphone);
    noticeDeviceChange('camera', Track.Source.Camera);

    const micOn = local.isMicrophoneEnabled;
    const cameraOn = local.isCameraEnabled;
    const sharing = local.isScreenShareEnabled;
    if (room.state === ConnectionState.Connected) {
      if (ready.microphone) micWanted = micOn;
      if (ready.camera) cameraWanted = cameraOn;
      if (!restoring) wasSharing = sharing;
    }
    setControl(micButton, {
      icon: micOn ? 'mic' : 'micOff',
      label: micOn ? 'Mute' : 'Unmute',
      off: !micOn,
      disabled: !ready.microphone,
      shortcut: keysFor('microphone'),
    });
    setControl(cameraButton, {
      icon: cameraOn ? 'video' : 'videoOff',
      label: cameraOn ? 'Stop video' : 'Start video',
      off: !cameraOn,
      disabled: !ready.camera || dataSaver === 'audio',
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
        asking.length > 0
          ? { text: String(asking.length), label: `${asking.length} asking to join`, kind: 'attention' }
          : { text: String(everyone), label: `${everyone} in the call`, kind: 'quiet' },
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
    if (people.panel.open) dismissRequest(); // the list says it now
    // Measured only while Settings is open.
    measuring.abort();
    if (settings.panel.open) {
      void settings.refresh(room);
      settings.showConnection(undefined);
      measuring = new AbortController();
      void measureConnection(room, (summary) => settings.showConnection(summary), measuring.signal);
    }
    if (chat.panel.open) {
      unread = 0;
      chat.focus();
    }
    render();
  }

  // ---- Everyone's actions -------------------------------------------------

  /** Runs an action and says when it fails, unless `failure` has nothing to say. */
  async function attempt(action: () => Promise<unknown>, failure: (error: unknown) => string | undefined): Promise<void> {
    try {
      await action();
    } catch (error) {
      const text = failure(error);
      if (text) toast(text, 'error');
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
      (error) => (isScreenShareCancelled(error) ? undefined : deviceErrorMessage(error, 'screen')),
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

  // ---- Raised hands -------------------------------------------------------

  async function toggleHand(): Promise<void> {
    await sendHand({ raised: !hands.has(local.identity) });
  }

  /** Tells the room about a hand, this person's own or, for a host, someone else's. */
  async function sendHand(message: HandMessage, to?: string[]): Promise<void> {
    try {
      await sendMessage(room, HAND_TOPIC, encodeHand(message), to);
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
      await sendMessage(room, CHAT_TOPIC, encodeChat(text));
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
      toast(memberFailure(error), 'error');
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

  let dismissRequest = (): void => {};

  /** Tells a host who has just asked to join, unless the list is in view. */
  function pointOut(arrived: Knock[]): void {
    const waiting = requests.pending.length;
    if (waiting === 0) dismissRequest();
    const first = arrived[0];
    if (first) chime();
    if (!first || people.panel.open) return;
    dismissRequest = toast(waiting > 1 ? `${first.name} and ${waiting - 1} more are asking to join.` : `${first.name} is asking to join.`, 'info', {
      label: 'Review',
      run: () => openPanel('people'),
    });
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
    void attempt(() => local.setMicrophoneEnabled(false), () => 'The microphone could not be muted. Use the Mute button.');
  };
  document.addEventListener('keydown', (event) => {
    if (document.querySelector('dialog[open]')) return;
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
        if (!talking && !micButton.disabled && !local.isMicrophoneEnabled && local.getTrackPublication(Track.Source.Microphone)) {
          talking = true;
          void attempt(() => local.setMicrophoneEnabled(true), (error) => deviceErrorMessage(error, 'microphone'));
        }
        break;
    }
  }, { signal: over.signal });
  document.addEventListener('keyup', (event) => {
    if (event.key === ' ') stopTalking();
  }, { signal: over.signal });
  window.addEventListener('blur', stopTalking, { signal: over.signal });

  document.addEventListener('visibilitychange', () => {
    unseen = unseen && document.hidden;
    schedule();
  }, { signal: over.signal });
  // Closing the tab by accident ends more than one's own part for a host and
  // for whoever is sharing, so the browser asks them first.
  window.addEventListener('beforeunload', (event) => {
    const missed = isMember || local.isScreenShareEnabled;
    if (joined && !leaving && missed && room.remoteParticipants.size > 0) event.preventDefault();
  }, { signal: over.signal });
  window.addEventListener('pagehide', () => void room.disconnect(), { signal: over.signal });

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
      schedule();
    })
    // Newcomers learn about hands already up from their owners, once they can
    // receive messages: earlier ones are lost.
    .on(RoomEvent.ParticipantActive, (participant: Participant) => {
      if (hands.has(local.identity)) void sendHand({ raised: true }, [participant.identity]);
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
    .on(RoomEvent.DataReceived, (_payload, participant, _kind, topic) => {
      // Messages from the server have no sender. Someone who has only just
      // joined can pass for it, so this is only a hint: the list itself is
      // read from the server.
      if (topic === KNOCKS_TOPIC && !participant && isMember) void requests.refresh();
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
      if (!joined) {
        // When connecting fails, connect() says why right after this. When the
        // server ends it, as for someone removed, connect() may never settle.
        window.setTimeout(() => finish(describeEnd(reason)));
        return;
      }
      if (!leaving && shouldRejoin(reason)) void rejoin(reason);
      else finish(describeEnd(reason));
    });

  onMessage(room, HAND_TOPIC, MAX_ENCODED_HAND, (text, from) => {
    const hand = decodeHand(text);
    if (hand) receiveHand(hand, from);
  });
  onMessage(room, CHAT_TOPIC, MAX_ENCODED_CHAT, (encoded, from) => {
    const text = decodeChat(encoded);
    if (text === null) return;
    chat.add(message(from, text, false));
    if (!chat.panel.open) unread++;
    schedule();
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

  function finish(ending: Explanation, action = 'Rejoin'): void {
    if (ended) return;
    ended = true;
    rejoining = false;
    over.abort();
    closeDialogs();
    if (!joined) {
      // The lobby's devices were never handed to the call, which would stop them.
      for (const opening of [init.audio, init.video]) void opening.then((track) => track?.stop()).catch(() => undefined);
    }
    mutedSpeech.stop();
    measuring.abort();
    cancelAnimationFrame(frame);
    stage.destroy();
    document.title = brand().name;
    showMessage(root, { ...ending, action: { label: action, onClick: () => window.location.reload() }, home: true });
  }

  // ---- Rejoining ----------------------------------------------------------

  /** How long to keep trying after the connection broke for good. */
  const REJOIN_GIVE_UP_MS = 5 * 60_000;

  /**
   * Joins again as the same participant after LiveKit gave up on resuming
   * the connection, with the microphone and camera as they were. It keeps
   * trying while the network or the server is away, and stops when the
   * server refuses: then the call is over for this person.
   */
  async function rejoin(reason?: DisconnectReason): Promise<void> {
    rejoining = restoring = true;
    ready.microphone = ready.camera = false;
    mutedSpeech.stop();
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
        connectionBanner.hidden = true;
        await restoreMedia();
        if (isMember) void requests.refresh();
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
        window.removeEventListener('online', done);
        resolve();
      };
      const timer = window.setTimeout(done, ms);
      window.addEventListener('online', done, { signal: over.signal });
    });
  }

  /** The ending to show when an attempt to rejoin was refused, or nothing to try again. */
  function rejoinFailure(error: unknown): Explanation | undefined {
    if (error instanceof ApiError) {
      if (isPassing(error)) return undefined;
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
    if (rejoining) return; // the connection broke again meanwhile
    restoring = false;
    ready.microphone = ready.camera = true;
    if (wasSharing) toast('You are back in the call. Share your screen again to keep presenting.');
  }

  // ---- Start --------------------------------------------------------------

  try {
    await room.connect(grant.url, grant.token);
    if (ended) return;
    joined = true;
    storage.addRecentRoom(init.room);
    if (init.waited) {
      chime();
      unseen = document.hidden;
      showTitle(0);
    }
  } catch (error) {
    if (leaving) finish(describeEnd(DisconnectReason.CLIENT_INITIATED));
    else finish(describeConnectError(error), 'Try again');
    return;
  }
  if (isMember) void requests.refresh();

  keepScreenOn(over.signal);
  const publishing = Promise.all([
    publishPreview(init.audio, Track.Source.Microphone, 'microphone'),
    publishPreview(init.video, Track.Source.Camera, 'camera'),
  ]);
  if (choices.audiooutput && supportsAudioOutputSelection()) {
    await room.switchActiveDevice('audiooutput', choices.audiooutput).catch(() => false);
  }
  await room.startAudio().catch(() => {
    audioBanner.hidden = false;
  });
  render();
  await publishing;
  if (ended) return;
  void settings.refresh(room); // so the device pickers are ready when opened

  /** Publishes a device from the lobby, which may still be waiting for permission. */
  async function publishPreview(
    opening: Promise<LocalAudioTrack | LocalVideoTrack | undefined>,
    source: Track.Source,
    what: 'microphone' | 'camera',
  ): Promise<void> {
    try {
      const track = await opening;
      // Rejoining brings the devices back itself.
      const unwanted = ended || restoring || local.getTrackPublication(source) || (what === 'camera' && dataSaver === 'audio');
      if (unwanted) track?.stop();
      else if (track) await local.publishTrack(track, { source });
    } catch (error) {
      if (!ended) toast(deviceErrorMessage(error, what), 'error');
    }
    if (!restoring) ready[what] = true;
    schedule();
  }
}

/** What to tell a host whose action failed. */
function memberFailure(error: unknown): string {
  return error instanceof ApiError ? error.message : 'That did not work. Try again.';
}
