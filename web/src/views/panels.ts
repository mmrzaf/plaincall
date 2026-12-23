import { Participant, Room } from 'livekit-client';
import { append, field, h, setText } from '../dom';
import { icon } from '../icons';
import { MAX_CHAT_LENGTH, MAX_KEPT, continues, type ChatMessage } from '../chat';
import { splitLinks } from '../links';
import type { Knock } from '../api';
import { displayName, initials } from './tiles';
import { deviceOptionsFor, type DeviceSelectors } from './devicePicker';
import { supportsAudioOutputSelection } from '../devices';
import { DATA_SAVER_LEVELS, isDataSaver, type DataSaver } from '../media';
import type { Hands } from '../hands';
import { formatRate, type ConnectionSummary } from '../stats';

/** A side panel with a title and a close button. */
export class Panel {
  readonly el: HTMLElement;
  readonly body = h('div', { class: 'panel-body' });

  constructor(title: string, onClose: () => void) {
    this.el = h(
      'aside',
      { class: 'panel', hidden: true, 'aria-label': title },
      h(
        'div',
        { class: 'panel-head' },
        h('h2', null, title),
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': `Close ${title.toLowerCase()}`, onclick: onClose }, icon('x')),
      ),
      this.body,
    );
  }

  get open(): boolean {
    return !this.el.hidden;
  }

  set open(value: boolean) {
    this.el.hidden = !value;
  }
}

export interface PeopleActions {
  answer(knock: Knock, admit: boolean): void;
  remove(participant: Participant): void;
  mute(participant: Participant): void;
  lowerHand(participant: Participant): void;
  muteGuests(): void;
  toggleLock(): void;
  end(): void;
}

/** Lists everyone in the call. Members also get moderation controls. */
export class PeoplePanel {
  readonly panel: Panel;
  private readonly list = h('ul', { class: 'people' });
  private readonly knockList = h('ul', { class: 'people', 'aria-label': 'Asking to join' });
  private readonly knockSection = h(
    'section',
    { class: 'knock-section', hidden: true },
    h('h3', { class: 'section-title' }, 'Asking to join'),
    this.knockList,
  );
  private shownKnocks = '';
  private shownLock: boolean | undefined;
  private readonly rows = new Map<string, PersonRow>();
  private readonly muteAllButton = h('button', { class: 'btn wide', type: 'button' }, icon('micOff', 18), 'Mute all guests');
  private readonly lockButton = h('button', { class: 'btn wide', type: 'button' });
  private readonly endButton = h('button', { class: 'btn danger wide', type: 'button' }, 'End call for everyone');

  constructor(
    private readonly isMember: boolean,
    private readonly actions: PeopleActions,
    onClose: () => void,
  ) {
    this.panel = new Panel('People', onClose);
    this.panel.body.append(this.knockSection, this.list);
    if (isMember) {
      this.muteAllButton.addEventListener('click', () => actions.muteGuests());
      this.lockButton.addEventListener('click', () => actions.toggleLock());
      this.endButton.addEventListener('click', () => actions.end());
      this.panel.body.append(
        h(
          'div',
          { class: 'panel-actions' },
          this.muteAllButton,
          this.lockButton,
          h('p', { class: 'muted small' }, 'In a locked room, new guests ask to join and a host lets them in. Hosts can always join.'),
          this.endButton,
        ),
      );
    }
  }

  update(room: Room, locked: boolean, busy: boolean, knocks: Knock[], hands: Hands): void {
    this.showKnocks(knocks);
    if (this.isMember) {
      if (this.shownLock !== locked) {
        this.shownLock = locked;
        this.lockButton.replaceChildren(icon(locked ? 'lockOpen' : 'lock', 18), locked ? 'Unlock room' : 'Lock room');
      }
      this.muteAllButton.disabled = busy;
      this.lockButton.disabled = busy;
      this.endButton.disabled = busy;
    }
    if (!this.panel.open) return;

    // Rows live as long as the person is in the call and change in place, so
    // keyboard focus on a row's buttons survives every update.
    // Raised hands first, in the order they went up.
    const raised = hands.order();
    const rank = (p: Participant): number => (raised.includes(p.identity) ? raised.indexOf(p.identity) : raised.length);
    const participants = [room.localParticipant, ...room.remoteParticipants.values()].sort((a, b) => rank(a) - rank(b));
    const present = new Set(participants.map((p) => p.identity));
    for (const [identity, row] of this.rows) {
      if (!present.has(identity)) {
        row.el.remove();
        this.rows.delete(identity);
      }
    }
    participants.forEach((participant, index) => {
      let row = this.rows.get(participant.identity);
      if (!row) {
        row = new PersonRow(participant, participant === room.localParticipant, this.isMember, this.actions);
        this.rows.set(participant.identity, row);
      }
      row.update(participant, busy, hands.has(participant.identity));
      // Move a row only when it is out of place: moving the focused row would blur it.
      const at = this.list.children[index];
      if (at !== row.el) this.list.insertBefore(row.el, at ?? null);
    });
  }

  /** Lists join requests, rebuilding only when the requests change so focus stays put. */
  private showKnocks(knocks: Knock[]): void {
    const key = knocks.map((k) => k.id).join(',');
    if (key === this.shownKnocks) return;
    this.shownKnocks = key;
    this.knockSection.hidden = knocks.length === 0;
    this.knockList.replaceChildren(
      ...knocks.map((knock) =>
        h(
          'li',
          { class: 'person' },
          h('span', { class: 'avatar small', 'aria-hidden': 'true' }, initials(knock.name)),
          h('span', { class: 'person-name' }, knock.name),
          h(
            'button',
            { class: 'btn compact', type: 'button', 'aria-label': `Turn away ${knock.name}`, onclick: () => this.actions.answer(knock, false) },
            'Deny',
          ),
          h(
            'button',
            { class: 'btn compact primary', type: 'button', 'aria-label': `Let ${knock.name} in`, onclick: () => this.actions.answer(knock, true) },
            'Admit',
          ),
        ),
      ),
    );
  }
}

/** One person in the People list, updated in place. */
class PersonRow {
  readonly el: HTMLElement;
  private readonly avatar = h('span', { class: 'avatar small', 'aria-hidden': 'true' });
  private readonly name = h('span');
  private readonly host = h('span', { class: 'chip', hidden: true }, 'Host');
  private readonly handMark = h('span', { class: 'hand-mark', title: 'Hand raised', hidden: true }, icon('hand', 16));
  private readonly mutedMark = h('span', { class: 'muted-mic', title: 'Muted', hidden: true }, icon('micOff', 16));
  private readonly lowerButton: HTMLButtonElement | null;
  private readonly muteButton: HTMLButtonElement | null;
  private readonly removeButton: HTMLButtonElement | null;

  constructor(
    participant: Participant,
    private readonly local: boolean,
    moderate: boolean,
    actions: PeopleActions,
  ) {
    const canModerate = moderate && !local;
    this.muteButton = canModerate
      ? h('button', { class: 'icon-btn', type: 'button', title: 'Mute microphone', onclick: () => actions.mute(participant) }, icon('mic', 18))
      : null;
    this.lowerButton = canModerate
      ? h(
          'button',
          { class: 'icon-btn lower-hand', type: 'button', title: 'Hand raised. Lower it', hidden: true, onclick: () => actions.lowerHand(participant) },
          icon('hand', 18),
        )
      : null;
    this.removeButton = canModerate
      ? h('button', { class: 'icon-btn danger', type: 'button', title: 'Remove from call', onclick: () => actions.remove(participant) }, icon('userX', 18))
      : null;
    this.el = h(
      'li',
      { class: 'person' },
      this.avatar,
      h('span', { class: 'person-name' }, this.name, this.host),
      this.handMark,
      this.mutedMark,
      this.lowerButton,
      this.muteButton,
      this.removeButton,
    );
  }

  update(participant: Participant, busy: boolean, hand: boolean): void {
    const name = displayName(participant);
    setText(this.avatar, initials(name));
    setText(this.name, this.local ? `${name} (you)` : name);
    this.host.hidden = participant.attributes['role'] !== 'member';
    // A host's Lower hand button shows the raised hand itself.
    this.handMark.hidden = !hand || this.lowerButton !== null;
    if (this.lowerButton) {
      if (!hand && document.activeElement === this.lowerButton) this.removeButton?.focus();
      this.lowerButton.hidden = !hand;
      this.lowerButton.setAttribute('aria-label', `Lower ${name}'s hand`);
    }
    const micOn = participant.isMicrophoneEnabled;
    this.mutedMark.hidden = micOn;
    if (this.muteButton) {
      // Muting hides the button; keep focus in the row instead of losing it.
      if (!micOn && document.activeElement === this.muteButton) this.removeButton?.focus();
      this.muteButton.hidden = !micOn;
      this.muteButton.disabled = busy;
      this.muteButton.setAttribute('aria-label', `Mute ${name}`);
    }
    if (this.removeButton) {
      this.removeButton.disabled = busy;
      this.removeButton.setAttribute('aria-label', `Remove ${name}`);
    }
  }
}

export interface SettingsActions {
  device(kind: 'audioinput' | 'audiooutput' | 'videoinput', deviceId: string): void;
  mirror(on: boolean): void;
  sounds(on: boolean): void;
  dataSaver(level: DataSaver): void;
  shortcuts(): void;
}

/** Device pickers and the few call-wide preferences. */
export class SettingsPanel {
  readonly panel: Panel;
  private readonly selectors: DeviceSelectors;
  private readonly mirror = h('input', { type: 'checkbox' });
  private readonly sounds = h('input', { type: 'checkbox' });
  private readonly saver = h(
    'select',
    { class: 'input', 'aria-label': 'Data saver' },
    ...DATA_SAVER_LEVELS.map((level) => h('option', { value: level.id }, level.label)),
  );
  private readonly saverHint = h('p', { class: 'muted small field-hint' });
  private readonly connection = h('dl', { class: 'stats' });

  constructor(actions: SettingsActions, mirror: boolean, sounds: boolean, saver: DataSaver, onClose: () => void) {
    this.panel = new Panel('Settings', onClose);
    this.selectors = {
      audioinput: h('select', { class: 'input', 'aria-label': 'Microphone' }),
      audiooutput: h('select', { class: 'input', 'aria-label': 'Speaker' }),
      videoinput: h('select', { class: 'input', 'aria-label': 'Camera' }),
    };
    for (const kind of ['audioinput', 'audiooutput', 'videoinput'] as const) {
      this.selectors[kind].addEventListener('change', () => actions.device(kind, this.selectors[kind].value));
    }
    this.mirror.checked = mirror;
    this.mirror.addEventListener('change', () => actions.mirror(this.mirror.checked));
    this.sounds.checked = sounds;
    this.sounds.addEventListener('change', () => actions.sounds(this.sounds.checked));
    this.saver.value = saver;
    this.showSaverHint();
    this.saver.addEventListener('change', () => {
      if (!isDataSaver(this.saver.value)) return;
      this.showSaverHint();
      actions.dataSaver(this.saver.value);
    });

    append(this.panel.body, [
      field('Microphone', this.selectors.audioinput),
      field('Camera', this.selectors.videoinput),
      supportsAudioOutputSelection() ? field('Speaker', this.selectors.audiooutput) : null,
      check(this.mirror, 'Mirror my camera', 'Only changes how you see yourself.'),
      check(this.sounds, 'Sounds', 'A chime when someone asks to join, and when you are let in.'),
      field('Data saver', this.saver),
      this.saverHint,
      h('section', { class: 'stats-section', 'aria-label': 'Connection' }, h('h3', null, 'Connection'), this.connection),
      h('button', { class: 'btn compact shortcuts-button', type: 'button', onclick: () => actions.shortcuts() }, 'Keyboard shortcuts'),
    ]);
    this.showConnection(undefined);
  }

  /** Shows how this browser's media travels; undefined while it is measured. */
  showConnection(summary: ConnectionSummary | undefined): void {
    const rows: [string, string][] = [];
    if (!summary) {
      rows.push(['Status', 'Measuring…']);
    } else {
      rows.push(['Route', summary.route ?? 'Not connected']);
      if (summary.roundTripMs !== undefined) rows.push(['Round trip', `${summary.roundTripMs} ms`]);
      for (const line of summary.sent) {
        const limit = line.limitedBy === 'bandwidth' ? ', held back by bandwidth' : line.limitedBy === 'cpu' ? ', held back by this device' : '';
        rows.push([`Sending ${line.label.toLowerCase()}`, `${[line.detail, formatRate(line.kbps)].filter(Boolean).join(', ')}${limit}`]);
      }
      const { streams, kbps, lossPercent } = summary.received;
      rows.push([
        'Receiving',
        streams === 0
          ? 'Nothing yet'
          : `${streams} ${streams === 1 ? 'stream' : 'streams'}, ${formatRate(kbps)}` +
            (lossPercent === undefined ? '' : lossPercent === 0 ? ', no loss' : `, ${lossPercent.toFixed(lossPercent < 1 ? 1 : 0)}% lost`),
      ]);
    }
    this.connection.replaceChildren(...rows.flatMap(([term, value]) => [h('dt', null, term), h('dd', null, value)]));
  }

  private showSaverHint(): void {
    setText(this.saverHint, DATA_SAVER_LEVELS.find((level) => level.id === this.saver.value)?.hint ?? '');
  }

  async refresh(room: Room): Promise<void> {
    await deviceOptionsFor(this.selectors, (kind) => room.getActiveDevice(kind));
  }
}

function check(input: HTMLInputElement, label: string, hint: string): HTMLElement {
  const text = h('span', null, h('span', { class: 'check-label' }, label), h('span', { class: 'muted small block' }, hint));
  return h('label', { class: 'check' }, input, text);
}

/** The room's chat. Messages last only as long as the call. */
export class ChatPanel {
  readonly panel: Panel;
  private readonly list = h('ul', { class: 'chat-list', role: 'log', 'aria-live': 'polite', 'aria-label': 'Messages' });
  private readonly empty = h('p', { class: 'muted small' }, 'No messages yet. Messages are visible only while you are in the call.');
  private readonly input = h('textarea', {
    class: 'input chat-input',
    rows: 2,
    maxLength: MAX_CHAT_LENGTH,
    placeholder: 'Message everyone',
    'aria-label': 'Message',
  });
  private last: ChatMessage | undefined;

  constructor(
    private readonly send: (text: string) => Promise<boolean>,
    onClose: () => void,
  ) {
    this.panel = new Panel('Chat', onClose);
    const form = h(
      'form',
      { class: 'chat-form' },
      this.input,
      h('button', { class: 'btn primary', type: 'submit' }, 'Send'),
    );
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.submit();
    });
    // Enter sends, Shift+Enter starts a new line.
    this.input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        void this.submit();
      }
    });
    this.panel.body.classList.add('chat');
    this.panel.body.append(h('div', { class: 'chat-scroll' }, this.empty, this.list), form);
  }

  focus(): void {
    this.input.focus();
    this.scroll(true);
  }

  add(message: ChatMessage): void {
    const scroller = this.list.parentElement;
    const nearEnd = !scroller || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
    this.empty.hidden = true;

    const follow = continues(this.last, message);
    this.last = message;
    const time = message.at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    this.list.append(
      h(
        'li',
        { class: `chat-message${message.mine ? ' mine' : ''}${follow ? ' follow' : ''}` },
        h('div', { class: 'chat-meta' }, h('span', { class: 'chat-name' }, message.mine ? 'You' : message.name), h('time', null, time)),
        h(
          'p',
          { class: 'chat-text' },
          ...splitLinks(message.text).map(({ text, href }) => (href ? h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text) : text)),
        ),
      ),
    );
    while (this.list.children.length > MAX_KEPT) this.list.firstElementChild?.remove();
    if (nearEnd || message.mine) this.scroll(false);
  }

  private async submit(): Promise<void> {
    const text = this.input.value;
    if (text.trim() === '') return;
    if (await this.send(text)) this.input.value = '';
    this.input.focus();
  }

  private scroll(force: boolean): void {
    const scroller = this.list.parentElement;
    if (scroller && (force || this.panel.open)) scroller.scrollTop = scroller.scrollHeight;
  }
}
