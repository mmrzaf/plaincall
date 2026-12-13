import { expect, test } from '@playwright/test';
import { joinCall, needKey, newUser, noMedia, openPeople, randomRoom, tile, tiles } from './helpers';

const micOnly = { micOn: true, cameraOn: false, mirror: true };

test('a host can mute one person or every guest', async ({ browser }) => {
  const key = needKey();
  const room = randomRoom();
  const host = await newUser(browser, { preferences: micOnly });
  const gus = await newUser(browser, { preferences: micOnly });
  const olu = await newUser(browser, { preferences: micOnly });
  await joinCall(host.page, room, 'Hal', { key });
  await joinCall(gus.page, room, 'Gus', { count: 2 });
  await joinCall(olu.page, room, 'Olu', { count: 3 });
  await openPeople(host.page);

  // Guests get no mute controls.
  await openPeople(gus.page);
  await expect(gus.page.getByRole('button', { name: /^Mute / })).toHaveCount(0);
  await expect(gus.page.getByRole('button', { name: 'Mute all guests' })).toHaveCount(0);

  // Mute one.
  await host.page.getByRole('button', { name: 'Mute Gus' }).click();
  await expect(gus.page.getByRole('button', { name: 'Unmute', exact: true })).toBeVisible();
  await expect(tile(host.page, 'Gus').locator('.badge[title="Muted"]')).toHaveCount(1);
  await expect(tile(host.page, 'Olu').locator('.badge[title="Muted"]')).toHaveCount(0);
  await expect(host.page.getByRole('button', { name: 'Mute Gus' })).toHaveCount(0);

  // Muting is a request: the person can turn the microphone back on.
  await gus.page.getByRole('button', { name: 'Unmute', exact: true }).click();
  await expect(tile(host.page, 'Gus').locator('.badge[title="Muted"]')).toHaveCount(0);

  // Mute every guest. The host stays unmuted.
  await host.page.getByRole('button', { name: 'Mute all guests' }).click();
  await expect(host.page.locator('.toast')).toContainText('2 guests were muted');
  for (const guest of [gus, olu]) {
    await expect(guest.page.getByRole('button', { name: 'Unmute', exact: true })).toBeVisible();
  }
  await expect(host.page.getByRole('button', { name: 'Mute', exact: true })).toBeVisible();
  await expect(tile(host.page, 'Hal').locator('.badge[title="Muted"]')).toHaveCount(0);

  // Nothing left to mute.
  await host.page.getByRole('button', { name: 'Mute all guests' }).click();
  await expect(host.page.locator('.toast')).toContainText('already muted');
  await expect(tiles(host.page)).toHaveCount(3);

  for (const u of [host, gus, olu]) await u.context.close();
});

test('keyboard focus in the People panel survives other people coming, going and muting', async ({ browser }) => {
  const room = randomRoom();
  const host = await newUser(browser, { preferences: noMedia });
  const guest = await newUser(browser, { preferences: { ...noMedia, micOn: true } });
  await joinCall(host.page, room, 'Hal', { key: needKey() });
  await joinCall(guest.page, room, 'Gus', { count: 2 });
  await openPeople(host.page);

  const remove = host.page.getByRole('button', { name: 'Remove Gus' });
  await remove.focus();
  await guest.page.getByRole('button', { name: 'Mute' }).click();
  await expect(host.page.locator('aside[aria-label="People"] .muted-mic:visible')).toHaveCount(2); // the host's and Gus's
  const late = await newUser(browser, { preferences: noMedia });
  await joinCall(late.page, room, 'Lea', { count: 3 });
  await expect(host.page.getByRole('button', { name: 'Remove Lea' })).toBeVisible();
  await expect(host.page.locator('.visually-hidden[role="status"]')).toHaveText('Lea joined');
  await late.page.getByRole('button', { name: 'Leave' }).click();
  await expect(host.page.getByRole('button', { name: 'Remove Lea' })).toHaveCount(0);
  await expect(host.page.locator('.visually-hidden[role="status"]')).toHaveText('Lea left');
  await late.context.close();
  await expect(remove).toBeFocused();

  // The toolbar says which panel is open.
  await expect(host.page.getByRole('button', { name: /^People/ })).toHaveAttribute('aria-expanded', 'true');
  await expect(host.page.getByRole('button', { name: /^Chat/ })).toHaveAttribute('aria-expanded', 'false');

  await host.context.close();
  await guest.context.close();
});

test('a guest raises a hand, everyone sees it, and a host lowers it', async ({ browser }) => {
  const room = randomRoom();
  const host = await newUser(browser, { preferences: noMedia });
  const guest = await newUser(browser, { preferences: noMedia });
  await joinCall(host.page, room, 'Hal', { key: needKey() });
  await joinCall(guest.page, room, 'Gus', { count: 2 });

  await guest.page.keyboard.press('h');
  await expect(guest.page.getByRole('button', { name: 'Lower hand' })).toBeVisible();
  await expect(tile(host.page, 'Gus').locator('.badge.hand')).toBeVisible();
  await expect(host.page.getByText('Gus raised a hand.')).toBeVisible();

  // Someone who joins later sees the hand too.
  const late = await newUser(browser, { preferences: noMedia });
  await joinCall(late.page, room, 'Lea', { count: 3 });
  await expect(tile(late.page, 'Gus').locator('.badge.hand')).toBeVisible();

  // Raised hands come first in the People list, and a host can lower one.
  await openPeople(host.page);
  await expect(host.page.locator('aside[aria-label="People"] .person').first()).toContainText('Gus');
  await host.page.getByRole('button', { name: "Lower Gus's hand" }).click();
  await expect(guest.page.getByText('A host lowered your hand.')).toBeVisible();
  await expect(guest.page.getByRole('button', { name: 'Raise hand' })).toBeVisible();
  await expect(tile(late.page, 'Gus').locator('.badge.hand')).toHaveCount(0);

  for (const u of [host, guest, late]) await u.context.close();
});
