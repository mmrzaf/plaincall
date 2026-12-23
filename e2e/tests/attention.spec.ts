import { expect, test, type Page } from '@playwright/test';
import { joinCall, needKey, newUser, noMedia, openLobby, openPeople, randomRoom, tiles } from './helpers';

/** Counts the chimes a page plays. */
async function countChimes(page: Page): Promise<() => Promise<number>> {
  await page.addInitScript(() => {
    const w = window as unknown as { __chimes: number };
    w.__chimes = 0;
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
      if (this.src.startsWith('blob:')) w.__chimes++;
      return play.call(this);
    };
  });
  return () => page.evaluate(() => (window as unknown as { __chimes: number }).__chimes);
}

test('a request to join and being let in reach people who are looking elsewhere', async ({ browser }) => {
  const room = randomRoom();
  const host = await newUser(browser, { preferences: noMedia });
  const hostChimes = await countChimes(host.page);
  await joinCall(host.page, room, 'Hal', { key: needKey() });
  await openPeople(host.page);
  await host.page.getByRole('button', { name: 'Lock room' }).click();
  await expect(host.page.getByRole('button', { name: 'Unlock room' })).toBeVisible();
  await host.page.getByRole('button', { name: 'Close people' }).click();
  // A tab in the background draws no frames.
  await host.page.evaluate(() => (window.requestAnimationFrame = () => 0));

  const guest = await newUser(browser, { preferences: noMedia });
  const guestChimes = await countChimes(guest.page);
  await guest.page.addInitScript(() => Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }));
  await openLobby(guest.page, room, 'Gus');
  await guest.page.getByRole('button', { name: 'Join call' }).click();
  await expect(guest.page).toHaveTitle(/^Waiting · /);
  await expect(host.page).toHaveTitle(/^\(1\) Asking to join · /);
  expect(await hostChimes()).toBe(1);

  await host.page.evaluate(() => (window.requestAnimationFrame = (draw) => window.setTimeout(() => draw(performance.now()), 16)));
  // The message leads to the list, and makes way for it.
  await host.page.getByRole('button', { name: 'Review' }).click();
  await expect(host.page.locator('.toast')).toBeHidden();
  await host.page.getByRole('button', { name: 'Let Gus in' }).click();
  await expect(guest.page).toHaveTitle(/^You are in · /);
  expect(await guestChimes()).toBe(1);
  await expect(host.page).toHaveTitle(new RegExp(`^${room} · `));
  await guest.page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(guest.page).toHaveTitle(new RegExp(`^${room} · `));

  // With sounds off, only the title says so.
  await host.page.getByRole('button', { name: 'Settings' }).click();
  await host.page.getByRole('checkbox', { name: /Sounds/ }).uncheck();
  const late = await newUser(browser, { preferences: noMedia });
  await openLobby(late.page, room, 'Lee');
  await late.page.getByRole('button', { name: 'Join call' }).click();
  await expect(host.page).toHaveTitle(/^\(1\) Asking to join · /);
  expect(await hostChimes()).toBe(1);
  for (const u of [host, guest, late]) await u.context.close();
});

test('closing the tab asks a host first, and staying keeps the call', async ({ browser }) => {
  const room = randomRoom();
  const host = await newUser(browser, { preferences: noMedia });
  const guest = await newUser(browser, { preferences: noMedia });
  await joinCall(host.page, room, 'Hal', { key: needKey() });
  await joinCall(guest.page, room, 'Gus', { count: 2 });
  await expect(tiles(host.page)).toHaveCount(2);

  const asked = host.page.waitForEvent('dialog');
  await host.page.close({ runBeforeUnload: true });
  const dialog = await asked;
  expect(dialog.type()).toBe('beforeunload');
  await dialog.dismiss();
  await host.page.getByRole('button', { name: 'Raise hand' }).click();
  await expect(guest.page.locator('.badge.hand')).toBeVisible();
  await expect(tiles(guest.page)).toHaveCount(2);

  // A guest just goes, and the others see it at once.
  await guest.page.close({ runBeforeUnload: true });
  await expect(tiles(host.page)).toHaveCount(1, { timeout: 5000 });
  for (const u of [host, guest]) await u.context.close();
});

test('blocked devices are named together, and do not stop anyone from joining', async ({ browser }) => {
  const user = await newUser(browser);
  await user.page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
  });
  await openLobby(user.page, randomRoom(), 'Gus');
  await expect(user.page.getByText('Allow camera and microphone access in your browser, or join without them.')).toBeVisible();
  // Turning the camera off leaves only the microphone to mention.
  await user.page.getByRole('button', { name: 'Turn camera off' }).click();
  await expect(user.page.getByText('Allow microphone access in your browser to use it.')).toBeVisible();
  await user.page.getByRole('button', { name: 'Join call' }).click();
  await expect(user.page.getByText('Waiting for the host to arrive…')).toBeVisible();
  await user.context.close();
});
