import { writeFileSync } from 'node:fs';
import { chromium, expect, test } from '@playwright/test';
import { chromiumArgs } from '../playwright.config';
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
  expect(text?.layers).toHaveLength(1);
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
  expect((await screenSender(guest.page))?.layers.length).toBeGreaterThan(1);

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
  // Polled, because the first answer can still describe a placeholder from before the microphone.
  await expect.poll(async () => (await audioSenders(guest.page)).map((s) => s.stereo)).toEqual([false]);

  await guest.page.getByRole('button', { name: 'Share' }).click();
  await expectVideo(host.page, '.screen-tile video');
  await expect.poll(async () => (await audioSenders(guest.page)).map((s) => s.stereo).sort()).toEqual([false, true]);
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

  // A share from the host is not shrunk with the cameras.
  await guest.page.keyboard.press('Escape');
  await host.page.getByRole('button', { name: 'Share' }).click();
  await expectVideo(guest.page, '.screen-tile video');
  await expect.poll(async () => Math.max(...(await receivedFrames(guest.page)).map((f) => f.width)), { timeout: 15_000 }).toBeGreaterThanOrEqual(1900);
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

/**
 * Writes a WAV file that sounds enough like a voice to pass noise suppression:
 * a pitch that glides, with harmonics, in syllable-length bursts.
 */
function voiceFile(path: string): string {
  const rate = 16_000;
  const samples = rate * 2;
  const data = Buffer.alloc(samples * 2);
  let phase = 0;
  for (let i = 0; i < samples; i++) {
    const t = i / rate;
    phase += (2 * Math.PI * (150 + 60 * Math.sin(2 * Math.PI * 0.7 * t))) / rate;
    const voice = Math.sin(phase) + 0.5 * Math.sin(2 * phase) + 0.3 * Math.sin(3 * phase);
    const syllables = 0.5 + 0.5 * Math.sin(2 * Math.PI * 4 * t);
    data.writeInt16LE(Math.round(voice * syllables * 9_000), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  writeFileSync(path, Buffer.concat([header, data]));
  return path;
}

test('someone talking while muted is told so, and can unmute from the hint', async ({ browserName }, testInfo) => {
  test.skip(browserName !== 'chromium', 'needs a fake microphone that plays a file');
  const talking = await chromium.launch({
    args: [...chromiumArgs, `--use-file-for-fake-audio-capture=${voiceFile(testInfo.outputPath('voice.wav'))}`],
  });
  const host = await newUser(talking, { preferences: { ...noMedia, micOn: true } });
  await joinCall(host.page, randomRoom(), 'Hal', { key: needKey() });

  // Talking with the microphone on is just talking.
  await host.page.waitForTimeout(2500);
  await expect(host.page.getByText('You are muted.')).toBeHidden();

  await host.page.getByRole('button', { name: 'Mute' }).click();
  await expect(host.page.getByText('You are muted.')).toBeVisible({ timeout: 5_000 });
  await host.page.getByRole('button', { name: 'Unmute' }).first().click();
  await expect(host.page.getByRole('button', { name: 'Mute' })).toBeVisible();

  await talking.close();
});
