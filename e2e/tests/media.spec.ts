import { expect, test } from '@playwright/test';
import {
  audioSenders,
  expectVideo,
  joinCall,
  needKey,
  newUser,
  noMedia,
  openSettings,
  randomRoom,
  receivedFrames,
  remoteVideo,
  tile,
  tiles,
  videoSenders,
} from './helpers';

// The screen share is the only video sender with a content hint set.
const screenSender = async (page: Parameters<typeof videoSenders>[0]) => (await videoSenders(page)).find((s) => s.screen);

test('a share starts sharp for text and switches to smooth motion while it runs', async ({ browser }) => {
  const room = randomRoom();
  const host = await newUser(browser, { preferences: noMedia });
  const guest = await newUser(browser, { preferences: noMedia });
  await joinCall(host.page, room, 'Hal', { key: needKey() });
  await joinCall(guest.page, room, 'Gus', { count: 2 });

  await guest.page.getByRole('button', { name: 'Share' }).click();
  await expectVideo(host.page, '.screen-tile video');
  const modeSelect = guest.page.getByLabel('Optimize share for');
  await expect(modeSelect).toHaveValue('text');
  await expect.poll(async () => (await screenSender(guest.page))?.degradationPreference).toBe('maintain-resolution');
  const text = await screenSender(guest.page);
  expect(text?.contentHint).toBe('text');
  expect(text?.frameRate).toBeLessThanOrEqual(15);
  // The viewer gets the full-size picture, not a half-size copy.
  await expect.poll(async () => Math.max(...(await receivedFrames(host.page)).map((f) => f.width))).toBeGreaterThanOrEqual(1900);

  await modeSelect.selectOption('motion');
  await expect.poll(async () => (await screenSender(guest.page))?.degradationPreference).toBe('maintain-framerate');
  const motion = await screenSender(guest.page);
  expect(motion?.contentHint).toBe('motion');
  expect(motion?.frameRate).toBeGreaterThan(15);
  // The share kept going: the viewer never lost it.
  await expect(host.page.locator('.screen-tile')).toHaveCount(1);
  await expectVideo(host.page, '.screen-tile video');

  // The choice is remembered for the next share.
  await guest.page.getByRole('button', { name: 'Stop sharing' }).click();
  await expect(modeSelect).toBeHidden();
  await guest.page.getByRole('button', { name: 'Share' }).click();
  await expect(modeSelect).toHaveValue('motion');
  await expect.poll(async () => (await screenSender(guest.page))?.contentHint).toBe('motion');

  await host.context.close();
  await guest.context.close();
});

test('shared audio goes out in stereo at music quality, the microphone does not', async ({ browser, browserName }) => {
  test.skip(browserName !== 'chromium', 'only Chromium captures audio with a fake screen');
  const room = randomRoom();
  const host = await newUser(browser, { preferences: noMedia });
  const guest = await newUser(browser, { preferences: { ...noMedia, micOn: true } });
  await joinCall(host.page, room, 'Hal', { key: needKey() });
  await joinCall(guest.page, room, 'Gus', { count: 2 });
  await expect.poll(async () => (await audioSenders(guest.page)).length).toBe(1);
  const [microphone] = await audioSenders(guest.page);
  expect(microphone?.stereo).toBe(false);

  await guest.page.getByRole('button', { name: 'Share' }).click();
  await expectVideo(host.page, '.screen-tile video');
  await expect.poll(async () => (await audioSenders(guest.page)).length).toBe(2);
  const shared = (await audioSenders(guest.page)).find((s) => s.stereo);
  expect(shared?.maxBitrate).toBeGreaterThanOrEqual(64_000);

  await host.context.close();
  await guest.context.close();
});

test('data saver shrinks cameras, keeps shares sharp, and audio only stops video both ways', async ({ browser }) => {
  const room = randomRoom();
  const host = await newUser(browser);
  const guest = await newUser(browser);
  await joinCall(host.page, room, 'Hal', { key: needKey() });
  await joinCall(guest.page, room, 'Gus', { count: 2 });
  await expectVideo(guest.page, remoteVideo('Hal'));
  await expect.poll(async () => Math.max(...(await receivedFrames(guest.page)).map((f) => f.width))).toBeGreaterThan(320);

  await openSettings(guest.page);
  await guest.page.getByLabel('Data saver').selectOption('low');
  await expect(guest.page.locator('.chip', { hasText: 'Data saver' })).toBeVisible();
  await expect.poll(async () => Math.max(...(await receivedFrames(guest.page)).map((f) => f.width)), { timeout: 15_000 }).toBeLessThanOrEqual(320);

  // A share from the host is not shrunk with the cameras: it arrives at the
  // size its tile needs, here the half-size layer for a 1000-pixel tile.
  await guest.page.keyboard.press('Escape');
  await host.page.getByRole('button', { name: 'Share' }).click();
  await expectVideo(guest.page, '.screen-tile video');
  await expect.poll(async () => Math.max(...(await receivedFrames(guest.page)).map((f) => f.width)), { timeout: 15_000 }).toBeGreaterThanOrEqual(960);
  await host.page.getByRole('button', { name: 'Stop sharing' }).click();

  await openSettings(guest.page);
  await guest.page.getByLabel('Data saver').selectOption('audio');
  await expect(guest.page.locator('.chip', { hasText: 'Audio only' })).toBeVisible();
  await expect(guest.page.getByRole('button', { name: 'Start video' })).toBeDisabled();
  await expect(tile(host.page, 'Gus').locator('.has-video')).toHaveCount(0);
  await expect(tile(guest.page, 'Hal').locator('.has-video')).toHaveCount(0);
  expect(await guest.page.locator('audio').count()).toBeGreaterThan(0);

  // The choice is kept for the next call.
  await guest.page.reload();
  await joinCall(guest.page, room, 'Gus', { count: 2 });
  await expect(guest.page.locator('.chip', { hasText: 'Audio only' })).toBeVisible();
  await openSettings(guest.page);
  await guest.page.getByLabel('Data saver').selectOption('off');
  await expectVideo(guest.page, remoteVideo('Hal'));
  await expect(guest.page.getByRole('button', { name: 'Start video' })).toBeEnabled();
  await expect(tiles(guest.page)).toHaveCount(2);

  await host.context.close();
  await guest.context.close();
});
