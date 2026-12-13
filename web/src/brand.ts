/** How this installation presents itself. The server writes it into the page. */
export interface Brand {
  name: string;
  /** A short line for the start and join pages, or empty. */
  notice: string;
  /** Address of the logo, or empty to use the built-in mark. */
  logo: string;
}

const DEFAULT: Brand = { name: 'PlainCall', notice: '', logo: '' };

/** Reads the content of the page's plaincall-brand meta tag. */
export function parseBrand(raw: string | null | undefined): Brand {
  if (!raw) return DEFAULT;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const text = (value: unknown): string => (typeof value === 'string' ? value : '');
    const logo = text(parsed['logo']);
    return {
      name: text(parsed['name']) || DEFAULT.name,
      notice: text(parsed['notice']),
      // Only the server's own logo route, never another origin.
      logo: logo.startsWith('/brand/') ? logo : '',
    };
  } catch {
    return DEFAULT;
  }
}

let current: Brand | undefined;

/** This page's brand. The dev server writes none, so it is PlainCall's own there. */
export function brand(): Brand {
  current ??= parseBrand(document.querySelector<HTMLMetaElement>('meta[name="plaincall-brand"]')?.content);
  return current;
}
