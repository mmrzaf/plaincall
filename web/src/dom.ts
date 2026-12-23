// Small helpers for building DOM without a framework.

export type Child = Node | string | null | undefined | false;

type Props = Record<string, unknown>;

/**
 * Creates an element. Props starting with "on" add event listeners, "class"
 * sets the class name, properties that exist on the element are assigned, and
 * everything else becomes an attribute. `null`, `undefined` and `false` props
 * and children are skipped.
 */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Props | null = null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    if (name.startsWith('on') && typeof value === 'function') {
      element.addEventListener(name.slice(2).toLowerCase(), value as EventListener);
    } else if (name === 'class') {
      element.className = String(value);
    } else if (name in element && !name.includes('-')) {
      (element as unknown as Props)[name] = value;
    } else {
      element.setAttribute(name, value === true ? '' : String(value));
    }
  }
  append(element, children);
  return element;
}

/** Appends children, turning strings into text nodes. */
export function append(parent: Element, children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    parent.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
}

/** A form control with a label above it. */
export function field(label: string, control: HTMLElement): HTMLElement {
  return h('label', { class: 'field' }, h('span', { class: 'label' }, label), control);
}

/** Text shown inside an element, kept in sync only when it changes. */
export function setText(element: Element, text: string): void {
  if (element.textContent !== text) element.textContent = text;
}

/** Shows information in a modal dialog with a Close button. */
export function infoDialog(title: string, body: Node): void {
  const dialog = h('dialog', { class: 'dialog', 'aria-labelledby': 'dialog-title' });
  const close = h('button', { class: 'btn', type: 'button', onclick: () => dialog.close() }, 'Close');
  append(dialog, [h('h2', { id: 'dialog-title' }, title), body, h('div', { class: 'dialog-actions' }, close)]);
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  close.focus();
}

/** Closes any open dialog, declining what it asks, when the page moves on without an answer. */
export function closeDialogs(): void {
  document.querySelectorAll<HTMLDialogElement>('dialog[open]').forEach((dialog) => dialog.close(''));
}

/**
 * Asks the person to confirm an action in a modal dialog. Resolves true only
 * when they choose the confirm button.
 */
export function confirmDialog(options: { title: string; message: string; confirmLabel: string }): Promise<boolean> {
  return new Promise((resolve) => {
    const dialog = h('dialog', { class: 'dialog', 'aria-labelledby': 'dialog-title' });
    const close = (result: boolean): void => dialog.close(result ? 'confirmed' : '');
    const cancel = h('button', { class: 'btn', type: 'button', onclick: () => close(false) }, 'Cancel');
    const confirm = h('button', { class: 'btn danger', type: 'button', onclick: () => close(true) }, options.confirmLabel);
    append(dialog, [
      h('h2', { id: 'dialog-title' }, options.title),
      h('p', null, options.message),
      h('div', { class: 'dialog-actions' }, cancel, confirm),
    ]);
    // However it closes, by a button, Escape or the call ending, it is answered.
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(dialog.returnValue === 'confirmed');
    });
    document.body.append(dialog);
    dialog.showModal();
    cancel.focus();
  });
}
