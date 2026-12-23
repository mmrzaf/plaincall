import { append, h } from '../dom';
import { icon, type IconName } from '../icons';

/** What a button in the call's control bar shows. */
export interface ControlState {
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
}

/** Makes a button for the control bar. */
export function control(kind: 'default' | 'leave' = 'default'): HTMLButtonElement {
  return h('button', { class: `control ${kind === 'leave' ? 'leave' : ''}`.trim(), type: 'button' });
}

const shownControls = new WeakMap<HTMLButtonElement, string>();

/** Shows a control's state, touching the button only when the state changed. */
export function setControl(button: HTMLButtonElement, state: ControlState): void {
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
