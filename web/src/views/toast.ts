import { append, h } from '../dom';

const TOAST_MS = 5000;
/** How long a toast with a button stays, so there is time to use it. */
const ACTION_TOAST_MS = 12000;

/** A short message over the call that goes away by itself. A new one replaces it. */
export class Toast {
  readonly el = h('div', { class: 'toast', role: 'status', 'aria-live': 'polite', hidden: true });
  private timer: number | undefined;

  /** Shows a message. Returns a way to take it away early, which does nothing once another has replaced it. */
  show(text: string, kind: 'info' | 'error' = 'info', action?: { label: string; run: () => void }): () => void {
    this.el.replaceChildren();
    append(this.el, [
      h('span', null, text),
      action
        ? h(
            'button',
            {
              class: 'btn compact primary',
              type: 'button',
              onclick: () => {
                this.el.hidden = true;
                action.run();
              },
            },
            action.label,
          )
        : null,
    ]);
    this.el.className = `toast ${kind}`;
    this.el.hidden = false;
    window.clearTimeout(this.timer);
    const timer = window.setTimeout(() => (this.el.hidden = true), action ? ACTION_TOAST_MS : TOAST_MS);
    this.timer = timer;
    return () => {
      if (this.timer === timer) this.el.hidden = true;
    };
  }
}
