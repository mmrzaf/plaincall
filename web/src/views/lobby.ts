import { LocalAudioTrack, LocalTrack, LocalVideoTrack, createAudioAnalyser } from 'livekit-client';
import { ApiError, isPassing, join, type JoinGrant } from '../api';
import {
  deviceErrorMessage,
  fillDeviceSelect,
  isDenied,
  listDevices,
  openCamera,
  openMicrophone,
  supportsAudioOutputSelection,
} from '../devices';
import { field, h, setText } from '../dom';
import { icon, setIcon } from '../icons';
import { brand } from '../brand';
import { DeviceSlot } from '../deviceSlot';
import { playChime } from '../chime';
import { storage, type DeviceChoices } from '../storage';
import type { CallInit } from './call';

/**
 * The server holds a waiting guest's request until something changes, so the
 * lobby asks again at once. This is the least time between two requests, for
 * when something in between ends them early.
 */
const MIN_ASK_MS = 1000;
/** How long to wait before asking again after the server could not be reached. */
const RETRY_MS = 3000;

/**
 * Shows the screen where people pick a name and check their devices before
 * joining. When they join, `onJoined` receives everything the call needs,
 * including the microphone and camera already open for the preview.
 */
export function showLobby(root: HTMLElement, room: string, onJoined: (init: CallInit) => void): void {
  const preferences = storage.getPreferences();
  const choices: DeviceChoices = storage.getDevices();
  let micOn = preferences.micOn;
  let cameraOn = preferences.cameraOn;
  let savedKey = storage.getKey();

  const microphone = new DeviceSlot<LocalAudioTrack>();
  const camera = new DeviceSlot<LocalVideoTrack>();
  let waited = false; // had to wait for a host before getting in
  let joined = false; // the call has taken over, and this screen is gone
  let stopMeter: () => void = () => {};
  let attemptId = 0; // changes whenever a join attempt is started or cancelled
  let waitTimer: number | undefined;
  let inFlight: AbortController | undefined;

  // ---- Elements -----------------------------------------------------------

  const previewVideo = h('video', { autoplay: true, playsInline: true, muted: true });
  const previewOff = h('div', { class: 'preview-off' });
  const meterBar = h('span');
  const micButton = h('button', { class: 'round', type: 'button' });
  const cameraButton = h('button', { class: 'round', type: 'button' });
  const preview = h(
    'div',
    { class: 'preview' },
    previewVideo,
    previewOff,
    h('div', { class: 'preview-controls' }, micButton, cameraButton),
    h('div', { class: 'meter', 'aria-hidden': 'true' }, meterBar),
  );

  const nameInput = h('input', {
    class: 'input',
    type: 'text',
    maxLength: 40,
    autocomplete: 'name',
    spellcheck: false,
    placeholder: 'Your name',
    value: storage.getName(),
  });
  const keyInput = h('input', {
    class: 'input',
    type: 'password',
    autocomplete: 'off',
    spellcheck: false,
    placeholder: 'Host key',
  });
  const keyArea = h('div', { class: 'key-area' });

  const micSelect = h('select', { class: 'input', 'aria-label': 'Microphone' });
  const cameraSelect = h('select', { class: 'input', 'aria-label': 'Camera' });
  const speakerSelect = h('select', { class: 'input', 'aria-label': 'Speaker' });
  const speakerTest = h(
    'button',
    { class: 'btn compact', type: 'button', 'aria-label': 'Test speaker', onclick: () => void testSpeaker() },
    icon('volume', 16),
    'Test',
  );
  // Where the browser cannot pick a speaker, the test still checks the default one.
  const speakerRow = h(
    'div',
    { class: 'field' },
    h('span', { class: 'label' }, 'Speaker'),
    h('div', { class: 'input-row' }, supportsAudioOutputSelection() ? speakerSelect : null, speakerTest),
  );

  const deviceArea = h(
    'details',
    { class: 'devices' },
    h('summary', null, 'Camera and microphone'),
    field('Microphone', micSelect),
    field('Camera', cameraSelect),
    speakerRow,
  );

  const notice = h('p', { class: 'notice', role: 'status', 'aria-live': 'polite' });
  const joinButton = h('button', { class: 'btn primary wide', type: 'submit' }, 'Join call');
  const waiting = h('div', { class: 'waiting', hidden: true });

  const form = h(
    'form',
    { class: 'card form', novalidate: true },
    h('h1', null, 'Join ', h('span', { class: 'room-name' }, room)),
    brand().notice ? h('p', { class: 'brand-notice' }, brand().notice) : null,
    field('Your name', nameInput),
    keyArea,
    deviceArea,
    notice,
    joinButton,
    waiting,
  );

  root.replaceChildren(
    h(
      'main',
      { class: 'lobby' },
      h(
        'header',
        { class: 'topbar' },
        h('a', { class: 'brand', href: '/' }, brand().logo ? h('img', { src: brand().logo, alt: '' }) : null, brand().name),
      ),
      h('div', { class: 'lobby-body' }, preview, form),
    ),
  );

  // ---- Preview ------------------------------------------------------------

  const currentDevice = (track?: LocalTrack): string | undefined => track?.mediaStreamTrack.getSettings().deviceId;

  function say(message: string, kind: 'info' | 'error' = 'info'): void {
    setText(notice, message);
    notice.className = `notice ${kind}`;
  }

  // Why a device could not be opened, until it can.
  const problems: { microphone?: unknown; camera?: unknown } = {};
  let shownProblem = '';

  /** Says which devices do not work. The camera and microphone open together, so both may fail. */
  function showProblems(): void {
    const { microphone: mic, camera: cam } = problems;
    const text =
      isDenied(mic) && isDenied(cam)
        ? 'Allow camera and microphone access in your browser, or join without them.'
        : [mic && deviceErrorMessage(mic, 'microphone'), cam && deviceErrorMessage(cam, 'camera')].filter(Boolean).join(' ');
    // Another message, such as a refused key, is not this one's to clear.
    if (text || notice.textContent === shownProblem) say(text, 'error');
    shownProblem = text;
  }

  function renderPreview(): void {
    const audio = microphone.current;
    const video = camera.current;
    previewVideo.classList.toggle('mirror', preferences.mirror);
    previewVideo.hidden = !video;
    previewOff.hidden = Boolean(video);
    setText(previewOff, cameraOn ? 'Camera unavailable' : 'Camera is off');

    setIcon(micButton, micOn && audio ? 'mic' : 'micOff');
    micButton.classList.toggle('off', !micOn || !audio);
    micButton.setAttribute('aria-label', micOn ? 'Mute microphone' : 'Unmute microphone');
    setIcon(cameraButton, cameraOn && video ? 'video' : 'videoOff');
    cameraButton.classList.toggle('off', !cameraOn || !video);
    cameraButton.setAttribute('aria-label', cameraOn ? 'Turn camera off' : 'Turn camera on');
  }

  function remember(): void {
    storage.setPreferences({ ...storage.getPreferences(), micOn, cameraOn });
  }

  async function refreshDevices(): Promise<void> {
    const [mics, cameras, speakers] = await Promise.all([
      listDevices('audioinput'),
      listDevices('videoinput'),
      listDevices('audiooutput'),
    ]);
    fillDeviceSelect(micSelect, mics, 'Microphone', currentDevice(microphone.current) ?? choices.audioinput);
    fillDeviceSelect(cameraSelect, cameras, 'Camera', currentDevice(camera.current) ?? choices.videoinput);
    fillDeviceSelect(speakerSelect, speakers, 'Speaker', choices.audiooutput);
  }

  function watchLevel(track: LocalAudioTrack): void {
    stopMeter();
    const analyser = createAudioAnalyser(track);
    let running = true;
    const tick = (): void => {
      if (!running) return;
      meterBar.style.width = `${Math.min(100, Math.round(analyser.calculateVolume() * 160))}%`;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    stopMeter = () => {
      running = false;
      meterBar.style.width = '0%';
      void analyser.cleanup();
      stopMeter = () => {};
    };
  }

  async function startMicrophone(): Promise<void> {
    stopMeter();
    problems.microphone = undefined;
    try {
      const track = await microphone.open(async () => {
        const opened = await openMicrophone(choices.audioinput);
        if (!micOn) await opened.mute();
        return opened;
      });
      if (track && !joined) watchLevel(track);
    } catch (error) {
      problems.microphone = error;
    }
    showProblems();
    renderPreview();
  }

  async function startCamera(): Promise<void> {
    stopCamera();
    try {
      const track = await camera.open(() => openCamera(choices.videoinput));
      if (!joined) track?.attach(previewVideo);
    } catch (error) {
      problems.camera = error;
    }
    showProblems();
    renderPreview();
  }

  function stopCamera(): void {
    camera.current?.detach(previewVideo);
    camera.close();
    problems.camera = undefined;
  }

  const onDeviceChange = (): void => void refreshDevices();
  navigator.mediaDevices.addEventListener('devicechange', onDeviceChange);

  micButton.addEventListener('click', async () => {
    micOn = !micOn;
    const audio = microphone.current;
    if (audio) {
      await (micOn ? audio.unmute() : audio.mute());
    } else if (micOn) {
      await startMicrophone();
    }
    remember();
    renderPreview();
  });

  cameraButton.addEventListener('click', async () => {
    cameraOn = !cameraOn;
    if (cameraOn) await startCamera();
    else {
      stopCamera();
      showProblems();
    }
    remember();
    renderPreview();
    void refreshDevices();
  });

  micSelect.addEventListener('change', async () => {
    choices.audioinput = micSelect.value;
    storage.setDevices(choices);
    await startMicrophone();
  });
  cameraSelect.addEventListener('change', async () => {
    choices.videoinput = cameraSelect.value;
    storage.setDevices(choices);
    if (cameraOn) await startCamera();
  });
  speakerSelect.addEventListener('change', () => {
    choices.audiooutput = speakerSelect.value;
    storage.setDevices(choices);
  });

  /** Plays a short chime on the chosen speaker, so people can hear it works. */
  async function testSpeaker(): Promise<void> {
    try {
      await playChime(choices.audiooutput);
      say('Playing a chime. If you heard nothing, pick another speaker or turn the volume up.');
    } catch {
      say('The test sound could not play on this speaker.', 'error');
    }
  }

  // ---- Host key -----------------------------------------------------------

  function renderKeyArea(open = false): void {
    if (savedKey) {
      keyArea.replaceChildren(
        h(
          'div',
          { class: 'key-saved' },
          icon('crown', 16),
          h('span', null, 'You will join as a host.'),
          h(
            'button',
            {
              class: 'link',
              type: 'button',
              onclick: () => {
                storage.clearKey();
                savedKey = '';
                renderKeyArea();
              },
            },
            'Forget key',
          ),
        ),
      );
      return;
    }
    const details = h(
      'details',
      { class: 'key-details', open },
      h('summary', null, 'I have a host key'),
      keyInput,
    );
    keyArea.replaceChildren(details);
  }

  // ---- Joining ------------------------------------------------------------

  function setBusy(busy: boolean): void {
    joinButton.disabled = busy;
    nameInput.disabled = busy;
    keyInput.disabled = busy;
    setText(joinButton, busy ? 'Joining…' : 'Join call');
  }

  type WaitKind = 'host' | 'knocking' | 'offline';
  const WAIT_TEXT: Record<WaitKind, [string, string]> = {
    host: ['Waiting for the host to arrive…', 'You will join automatically as soon as a host is in the call.'],
    knocking: ['Asking to join…', 'This room is locked. You will join as soon as a host lets you in.'],
    offline: ['Reconnecting to the server…', 'You keep your place. This page keeps trying.'],
  };

  function showWaiting(kind: WaitKind): void {
    const first = waiting.hidden;
    waited = true;
    setWaiting(true);
    const [title, detail] = WAIT_TEXT[kind];
    waiting.replaceChildren(
      h('div', { class: 'waiting-text' }, icon('loader', 18), h('span', null, title)),
      h('p', { class: 'muted' }, detail),
      h('button', { class: 'btn wide', type: 'button', onclick: cancelWaiting }, 'Cancel'),
    );
    if (first) {
      deviceArea.open = false;
      waiting.scrollIntoView({ block: 'nearest' });
    }
  }

  /** Swaps the join button for the wait, and puts away what no longer matters. */
  function setWaiting(on: boolean): void {
    waiting.hidden = !on;
    joinButton.hidden = on;
    form.classList.toggle('is-waiting', on);
    document.title = `${on ? 'Waiting · ' : ''}${room} · ${brand().name}`;
  }

  function cancelWaiting(): void {
    attemptId++;
    window.clearTimeout(waitTimer);
    inFlight?.abort();
    inFlight = undefined;
    setWaiting(false);
    setBusy(false);
    say('');
  }

  async function attempt(id: number, name: string, key: string, pending?: string, wait = false): Promise<void> {
    let grant: JoinGrant;
    const started = Date.now();
    inFlight = new AbortController();
    try {
      grant = await join({ room, name, key: key || undefined, request: pending, wait, signal: inFlight.signal });
    } catch (error) {
      if (id !== attemptId) return;
      const askAgain = (kind: WaitKind, request: string | undefined, delay: number): void => {
        showWaiting(kind);
        waitTimer = window.setTimeout(() => void attempt(id, name, key, request, true), delay);
      };
      if (error instanceof ApiError && (error.code === 'waiting_for_host' || error.code === 'knocking')) {
        const kind = error.code === 'knocking' ? 'knocking' : 'host';
        askAgain(kind, error.request, wait ? Math.max(0, MIN_ASK_MS - (Date.now() - started)) : 0);
        return;
      }
      // Once waiting, a server that is away or busy is something to ride out.
      if (!waiting.hidden && error instanceof ApiError && isPassing(error)) {
        askAgain('offline', pending, RETRY_MS);
        return;
      }
      setWaiting(false);
      setBusy(false);
      if (error instanceof ApiError && error.code === 'invalid_key') {
        storage.clearKey();
        savedKey = '';
        renderKeyArea(true);
        say(key === keyInput.value.trim() ? error.message : 'Your saved host key is no longer valid.', 'error');
        keyInput.focus();
        keyInput.select();
      } else {
        say(error instanceof Error ? error.message : 'Could not join the call.', 'error');
      }
      return;
    }
    if (id !== attemptId) return;
    inFlight = undefined;

    if (key) storage.setKey(key);
    handOver();
    onJoined({
      room,
      name,
      grant,
      key: grant.role === 'member' ? key : '',
      audio: microphone.settled(),
      video: camera.settled(),
      choices,
      cameraOn,
      micOn,
      waited,
    });
  }

  /** Stops watching and showing the devices, but leaves them open for the call. */
  function handOver(): void {
    joined = true;
    stopMeter();
    camera.current?.detach(previewVideo);
    navigator.mediaDevices.removeEventListener('devicechange', onDeviceChange);
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const name = nameInput.value.replace(/\s+/g, ' ').trim();
    if (!name) {
      say('Enter your name to join.', 'error');
      nameInput.focus();
      return;
    }
    say('');
    waited = false;
    storage.setName(name);
    setBusy(true);
    attemptId++;
    void attempt(attemptId, name, savedKey || keyInput.value.trim());
  });

  // ---- Start --------------------------------------------------------------

  renderKeyArea();
  renderPreview();
  void (async () => {
    await Promise.all([startMicrophone(), cameraOn ? startCamera() : undefined]);
    await refreshDevices();
    if (!nameInput.value) nameInput.focus();
  })();
}
