import { expect, test, type Page } from '@playwright/test';
import { joinCall, needKey, newUser, noMedia, openLobby, openPeople, randomRoom, tile, tiles } from './helpers';

/** Slows the camera down, as a real one is, and remembers every track it hands out. */
async function slowCamera(page: Page, ms: number | 'held'): Promise<void> {
  await page.addInitScript((delay) => {
    const w = window as unknown as { __cameras: MediaStreamTrack[]; __openCamera: () => void };
    w.__cameras = [];
    const held = new Promise<void>((resolve) => (w.__openCamera = resolve));
    const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      if (constraints?.video) await (delay === 'held' ? held : new Promise((resolve) => setTimeout(resolve, delay)));
      const stream = await open(constraints);
      w.__cameras.push(...stream.getVideoTracks());
      return stream;
    };
  }, ms);
}

const cameras = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as unknown as { __cameras: MediaStreamTrack[] }).__cameras.map((t) => t.readyState));

test('a camera turned off while it opens stays off', async ({ browser }) => {
  const user = await newUser(browser);
  await slowCamera(user.page, 700);
  await user.page.goto(`/${randomRoom()}`);
  await user.page.getByRole('button', { name: 'Turn camera off' }).click();
  await expect.poll(() => cameras(user.page)).toEqual(['ended']);
  await expect(user.page.getByText('Camera is off')).toBeVisible();

  // On, off and on again leaves one camera running, not two.
  await user.page.getByRole('button', { name: 'Turn camera on' }).click();
  await user.page.getByRole('button', { name: 'Turn camera off' }).click();
  await user.page.getByRole('button', { name: 'Turn camera on' }).click();
  await expect.poll(() => cameras(user.page)).toEqual(['ended', 'ended', 'live']);
  await user.context.close();
});

test('joining before the camera is open brings it into the call', async ({ browser }) => {
  const host = await newUser(browser);
  await slowCamera(host.page, 'held');
  await joinCall(host.page, randomRoom(), 'Hal', { key: needKey() });
  // Meanwhile the microphone, which is open already, can be used.
  await expect(host.page.getByRole('button', { name: 'Mute', exact: true })).toBeEnabled();
  expect(await cameras(host.page)).toEqual([]);
  await host.page.evaluate(() => (window as unknown as { __openCamera: () => void }).__openCamera());
  await expect(host.page.getByRole('button', { name: 'Stop video' })).toBeEnabled();
  expect(await cameras(host.page)).toEqual(['live']);
  await host.context.close();
});

test('closing the screen picker says nothing', async ({ browser }) => {
  const host = await newUser(browser, { preferences: noMedia });
  await host.page.addInitScript(() => {
    navigator.mediaDevices.getDisplayMedia = () => Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
  });
  await joinCall(host.page, randomRoom(), 'Hal', { key: needKey() });
  await host.page.getByRole('button', { name: 'Share', exact: true }).click();
  await host.page.waitForTimeout(500);
  // Asked once: a retrying check would wait until a wrong message has gone.
  expect(await host.page.locator('.toast').isVisible()).toBe(false);
  await host.context.close();
});

test('an answer that does not reach the server keeps the request on the list', async ({ browser }) => {
  const room = randomRoom();
  const host = await newUser(browser, { preferences: noMedia });
  await joinCall(host.page, room, 'Hal', { key: needKey() });
  await openPeople(host.page);
  await host.page.getByRole('button', { name: 'Lock room' }).click();
  await expect(host.page.getByRole('button', { name: 'Unlock room' })).toBeVisible();
  const guest = await newUser(browser, { preferences: noMedia });
  await openLobby(guest.page, room, 'Gus');
  await guest.page.getByRole('button', { name: 'Join call' }).click();

  await host.page.route('**/knocks/*', (route) => route.abort());
  await host.page.getByRole('button', { name: 'Let Gus in' }).click();
  await expect(host.page.locator('.toast')).toContainText('Could not reach the server');
  await host.page.unroute('**/knocks/*');
  await host.page.getByRole('button', { name: 'Let Gus in' }).click();
  await expect(tiles(guest.page)).toHaveCount(2);
  for (const u of [host, guest]) await u.context.close();
});

test('a click lands even when the call redraws under it, and a question closes with the call', async ({ browser }) => {
  const room = randomRoom();
  const host = await newUser(browser, { preferences: noMedia });
  const guest = await newUser(browser, { preferences: { ...noMedia, micOn: true } });
  await joinCall(host.page, room, 'Hal', { key: needKey() });
  await joinCall(guest.page, room, 'Gus', { count: 2 });
  // Pins appear from three people on.
  const third = await newUser(browser, { preferences: noMedia });
  await joinCall(third.page, room, 'Olu', { count: 3 });

  // Press on the pin's icon, let someone's microphone change, then release.
  const gus = tile(host.page, 'Gus');
  await gus.hover();
  await gus.locator('.tile-pin svg').hover();
  await host.page.mouse.down();
  await guest.page.getByRole('button', { name: 'Mute', exact: true }).click();
  await expect(gus.locator('.badge[title="Muted"]')).toBeVisible();
  await host.page.mouse.up();
  await expect(host.page.locator('.pinned-tile')).toHaveCount(1);

  await openPeople(host.page);
  await host.page.getByRole('button', { name: 'End call for everyone' }).click();
  await expect(host.page.getByRole('dialog')).toBeVisible();
  const other = await newUser(browser, { preferences: noMedia });
  await joinCall(other.page, room, 'Hana', { key: needKey(), count: 4 });
  await openPeople(other.page);
  await other.page.getByRole('button', { name: 'End call for everyone' }).click();
  await other.page.getByRole('button', { name: 'End call', exact: true }).click();
  await expect(host.page.getByRole('heading', { name: 'The call has ended' })).toBeVisible();
  await expect(host.page.getByRole('dialog')).toHaveCount(0);
  for (const u of [host, guest, third, other]) await u.context.close();
});

test('a guest keeps waiting when the server is busy', async ({ browser }) => {
  const room = randomRoom();
  const guest = await newUser(browser, { preferences: noMedia });
  let answers = 0;
  await guest.page.route('**/api/join', async (route) => {
    answers++;
    if (answers !== 2) return route.continue();
    await route.fulfill({ status: 429, json: { code: 'rate_limited', message: 'Too many requests. Wait a moment and try again.' } });
  });
  await openLobby(guest.page, room, 'Gus');
  await guest.page.getByRole('button', { name: 'Join call' }).click();
  await expect.poll(() => answers).toBeGreaterThanOrEqual(2);
  const host = await newUser(browser, { preferences: noMedia });
  await joinCall(host.page, room, 'Hal', { key: needKey() });
  await expect(tiles(guest.page)).toHaveCount(2);
  for (const u of [host, guest]) await u.context.close();
});
