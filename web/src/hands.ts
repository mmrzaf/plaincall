/** Data-message topic for raised hands. */
export const HAND_TOPIC = 'plaincall.hand';

/**
 * A hand message. Without `identity` it is about the sender's own hand.
 * With one, a host lowers someone else's hand.
 */
export interface HandMessage {
  raised: boolean;
  identity?: string;
}

export function encodeHand(message: HandMessage): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify(message));
}

export function decodeHand(payload: Uint8Array): HandMessage | null {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(payload)) as Partial<HandMessage>;
    if (typeof parsed.raised !== 'boolean') return null;
    if (parsed.identity !== undefined && typeof parsed.identity !== 'string') return null;
    return parsed.identity === undefined ? { raised: parsed.raised } : { raised: parsed.raised, identity: parsed.identity };
  } catch {
    return null;
  }
}

/** Who has a hand up, in the order they raised it. */
export class Hands {
  private readonly raised = new Map<string, number>();

  /**
   * Applies a message from sender, whom LiveKit names, so nobody can pose as
   * someone else. Anyone may raise or lower their own hand; only a host may
   * lower another's. Returns the identity whose hand changed, if any.
   */
  apply(message: HandMessage, sender: { identity: string; host: boolean }, now = Date.now()): string | undefined {
    const target = message.identity ?? sender.identity;
    if (target !== sender.identity && (message.raised || !sender.host)) return undefined;
    return this.set(target, message.raised, now) ? target : undefined;
  }

  /** Sets a hand directly, for this browser's own. Returns whether it changed. */
  set(identity: string, raised: boolean, now = Date.now()): boolean {
    if (raised === this.raised.has(identity)) return false;
    if (raised) this.raised.set(identity, now);
    else this.raised.delete(identity);
    return true;
  }

  has(identity: string): boolean {
    return this.raised.has(identity);
  }

  /** Identities with a hand up, first raised first. */
  order(): string[] {
    return [...this.raised.entries()].sort((a, b) => a[1] - b[1]).map(([identity]) => identity);
  }

  /** Forgets everyone not in the call. */
  keepOnly(present: ReadonlySet<string>): void {
    for (const identity of this.raised.keys()) if (!present.has(identity)) this.raised.delete(identity);
  }
}
