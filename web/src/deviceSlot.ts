/** Something that keeps a device busy until it is stopped. */
interface Stoppable {
  stop(): void;
}

/**
 * Holds one open device, such as the camera. Opening takes a while, and people
 * change their mind meanwhile: only the newest request counts, and a device
 * that opens too late is switched off again, so none runs unseen.
 */
export class DeviceSlot<T extends Stoppable> {
  private device: T | undefined;
  private opening: Promise<T | undefined> | undefined;
  private latest = 0;

  /** The open device, if there is one. */
  get current(): T | undefined {
    return this.device;
  }

  /**
   * Closes the current device and opens another. Resolves with nothing, and
   * never fails, when this request was overtaken by a newer one or a close.
   */
  open(start: () => Promise<T>): Promise<T | undefined> {
    this.close();
    const id = this.latest;
    const opening = start().then(
      (opened) => {
        if (id !== this.latest) {
          opened.stop();
          return undefined;
        }
        this.device = opened;
        this.opening = undefined;
        return opened;
      },
      (error: unknown) => {
        if (id !== this.latest) return undefined;
        this.opening = undefined;
        throw error;
      },
    );
    this.opening = opening;
    return opening;
  }

  close(): void {
    this.latest++;
    this.opening = undefined;
    this.device?.stop();
    this.device = undefined;
  }

  /** The device, once any opening under way has finished. Fails if that does. */
  settled(): Promise<T | undefined> {
    return this.opening ?? Promise.resolve(this.device);
  }
}
