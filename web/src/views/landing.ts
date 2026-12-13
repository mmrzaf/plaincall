import { brand } from '../brand';
import { h, setText } from '../dom';
import { icon } from '../icons';
import { normalizeRoom, randomRoomName } from '../rooms';
import { storage } from '../storage';

/** The installation's logo, or PlainCall's camera mark. */
function brandMark(): HTMLElement {
  const logo = brand().logo;
  return logo
    ? h('div', { class: 'logo custom' }, h('img', { src: logo, alt: '' }))
    : h('div', { class: 'logo', 'aria-hidden': 'true' }, icon('video', 26));
}

/** The start page: pick a room name, or make a random one. */
export function showLanding(root: HTMLElement, error?: string): void {
  const input = h('input', {
    class: 'input',
    type: 'text',
    maxLength: 48,
    autocomplete: 'off',
    autocapitalize: 'none',
    spellcheck: false,
    placeholder: 'Room name, like standup',
    'aria-label': 'Room name',
  });
  const status = h('p', { class: 'notice error', role: 'status', 'aria-live': 'polite' }, error ?? '');

  const form = h(
    'form',
    { class: 'landing-form', novalidate: true },
    input,
    h('button', { class: 'btn primary', type: 'submit' }, 'Join', icon('arrowRight', 18)),
  );
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const room = normalizeRoom(input.value);
    if (!room) {
      setText(status, 'Use 3 to 48 letters, digits and hyphens, for example team-standup.');
      input.focus();
      return;
    }
    window.location.assign(`/${room}`);
  });

  const random = h(
    'button',
    { class: 'btn', type: 'button', onclick: () => window.location.assign(`/${randomRoomName()}`) },
    icon('shuffle', 18),
    'Start a private room',
  );

  root.replaceChildren(
    h(
      'main',
      { class: 'center' },
      h(
        'section',
        { class: 'card landing' },
        brandMark(),
        h('h1', null, brand().name),
        h('p', { class: 'muted' }, 'Simple video calls. Pick a room name and share the link.'),
        brand().notice ? h('p', { class: 'brand-notice' }, brand().notice) : null,
        form,
        status,
        h('div', { class: 'or' }, h('span', null, 'or')),
        random,
        recentRooms(random),
      ),
    ),
  );
  input.focus();
}

/** Rooms this browser joined lately, each with a way to forget it. */
function recentRooms(fallback: HTMLElement): HTMLElement | null {
  const rooms = storage.getRecentRooms();
  if (rooms.length === 0) return null;
  const list = h('ul', { class: 'recent-list' });
  const section = h('nav', { class: 'recent', 'aria-label': 'Recent rooms' }, h('h2', null, 'Recent rooms'), list);
  for (const { room } of rooms) {
    const item = h(
      'li',
      null,
      h('a', { href: `/${room}` }, room),
      h(
        'button',
        {
          class: 'icon-btn',
          type: 'button',
          'aria-label': `Forget ${room}`,
          title: 'Forget this room',
          onclick: () => {
            storage.forgetRecentRoom(room);
            // Keep focus nearby: on a neighbouring room, or past the emptied list.
            const next = item.nextElementSibling ?? item.previousElementSibling;
            item.remove();
            if (next) {
              next.querySelector('a')?.focus();
            } else {
              section.remove();
              fallback.focus();
            }
          },
        },
        icon('x', 16),
      ),
    );
    list.append(item);
  }
  return section;
}
