import { ApiError, answerKnock, isPassing, listKnocks, type Knock, type KnockList } from './api';

/** The least time between two reads of the list, and the wait after one that failed. */
const GAP_MS = 300;
const RETRY_MS = 2000;

/** What JoinRequests tells the call. */
export interface JoinRequestEvents {
  /** The list changed. `arrived` holds those who were not on it before. */
  changed(arrived: Knock[]): void;
  /** An answer did not reach the server. */
  failed(error: unknown): void;
}

/** The people asking to join a locked room, as a host sees them. */
export class JoinRequests {
  private listed: Knock[] = [];
  private version = -1;
  private readonly answering = new Set<string>();
  private reading = false;
  private stale = false;

  constructor(
    private readonly room: string,
    private readonly key: string,
    private readonly events: JoinRequestEvents,
    private readonly over: AbortSignal,
  ) {}

  /** Everyone still waiting for an answer. */
  get pending(): Knock[] {
    return this.listed.filter((knock) => !this.answering.has(knock.id));
  }

  /**
   * Reads the list from the server, and again while word of changes comes in.
   * One read runs at a time, with a pause between two, so a burst of changes
   * costs a few requests.
   */
  async refresh(): Promise<void> {
    this.stale = true;
    if (this.reading) return;
    this.reading = true;
    while (this.stale && !this.over.aborted) {
      this.stale = false;
      let gap = GAP_MS;
      try {
        this.take(await listKnocks(this.room, this.key));
      } catch (error) {
        if (error instanceof ApiError && isPassing(error)) {
          this.stale = true;
          gap = RETRY_MS;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, gap));
    }
    this.reading = false;
  }

  async answer(knock: Knock, admit: boolean): Promise<void> {
    // Take the request off the list now; the server's next list confirms it.
    this.answering.add(knock.id);
    this.events.changed([]);
    try {
      await answerKnock(this.room, knock.id, admit, this.key);
    } catch (error) {
      // Still asking, unless the server says otherwise: offer it again.
      if (!(error instanceof ApiError && error.code === 'not_found')) this.answering.delete(knock.id);
      this.events.failed(error);
      this.events.changed([]);
    }
  }

  private take(list: KnockList): void {
    if (this.over.aborted || list.version <= this.version) return;
    this.version = list.version;
    const known = new Set(this.listed.map((knock) => knock.id));
    this.listed = list.knocks;
    const current = new Set(list.knocks.map((knock) => knock.id));
    for (const id of this.answering) if (!current.has(id)) this.answering.delete(id);
    this.events.changed(list.knocks.filter((knock) => !known.has(knock.id)));
  }
}
