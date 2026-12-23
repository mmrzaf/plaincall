import { describe, expect, it } from 'vitest';
import { DeviceSlot } from './deviceSlot';

class Device {
  live = true;
  stop(): void {
    this.live = false;
  }
}

/** A device that opens when told to. */
function slow(): { start: () => Promise<Device>; device: Device; ready: () => void; fail: (error: Error) => void } {
  const device = new Device();
  let ready = (): void => {};
  let fail = (_: Error): void => {};
  const opened = new Promise<Device>((resolve, reject) => {
    ready = () => resolve(device);
    fail = reject;
  });
  return { start: () => opened, device, ready, fail };
}

describe('DeviceSlot', () => {
  it('holds the device it opened and stops it on close', async () => {
    const slot = new DeviceSlot<Device>();
    const camera = slow();
    const opening = slot.open(camera.start);
    camera.ready();
    expect(await opening).toBe(camera.device);
    expect(slot.current).toBe(camera.device);
    slot.close();
    expect(camera.device.live).toBe(false);
    expect(slot.current).toBeUndefined();
  });

  it('stops a device that opens after it was closed', async () => {
    const slot = new DeviceSlot<Device>();
    const camera = slow();
    const opening = slot.open(camera.start);
    slot.close();
    camera.ready();
    expect(await opening).toBeUndefined();
    expect(camera.device.live).toBe(false);
    expect(slot.current).toBeUndefined();
  });

  it('keeps only the newest device, whichever opens first', async () => {
    const slot = new DeviceSlot<Device>();
    const [first, second] = [slow(), slow()];
    const openings = [slot.open(first.start), slot.open(second.start)];
    second.ready();
    first.ready();
    await Promise.all(openings);
    expect(slot.current).toBe(second.device);
    expect([first.device.live, second.device.live]).toEqual([false, true]);
  });

  it('reports a failure only while it still matters', async () => {
    const slot = new DeviceSlot<Device>();
    const [stale, current] = [slow(), slow()];
    const overtaken = slot.open(stale.start);
    const opening = slot.open(current.start);
    stale.fail(new Error('stale'));
    current.fail(new Error('busy'));
    expect(await overtaken).toBeUndefined();
    await expect(opening).rejects.toThrow('busy');
    expect(await slot.settled()).toBeUndefined();
  });

  it('hands over a device that is still opening', async () => {
    const slot = new DeviceSlot<Device>();
    expect(await slot.settled()).toBeUndefined();
    const camera = slow();
    void slot.open(camera.start);
    const settled = slot.settled();
    camera.ready();
    expect(await settled).toBe(camera.device);
  });
});
