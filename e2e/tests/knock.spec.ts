import { expect, test } from '@playwright/test';
import { joinCall, needKey, newUser, noMedia, openLobby, randomRoom, tiles } from './helpers';

test('in a locked room a host can turn someone away, and unlocking lets the rest in', async ({ browser }) => {
  const room = randomRoom();
  const host = await newUser(browser, { preferences: noMedia });
  await joinCall(host.page, room, 'Hal', { key: needKey() });
  await host.page.getByRole('button', { name: 'People' }).click();
  await host.page.getByRole('button', { name: 'Lock room' }).click();
  await expect(host.page.getByRole('button', { name: 'Unlock room' })).toBeVisible();

  const turnedAway = await newUser(browser, { preferences: noMedia });
  await openLobby(turnedAway.page, room, 'Tess');
  await turnedAway.page.getByRole('button', { name: 'Join call' }).click();
  await expect(turnedAway.page.getByText('Asking to join')).toBeVisible();
  await host.page.getByRole('button', { name: 'Turn away Tess' }).click();
  await expect(turnedAway.page.getByText('A host did not let you in.')).toBeVisible();
  await expect(turnedAway.page.getByRole('button', { name: 'Join call' })).toBeEnabled();

  const waiting = await newUser(browser, { preferences: noMedia });
  await openLobby(waiting.page, room, 'Wren');
  await waiting.page.getByRole('button', { name: 'Join call' }).click();
  await expect(host.page.getByRole('button', { name: 'Let Wren in' })).toBeVisible();
  await host.page.getByRole('button', { name: 'Unlock room' }).click();
  await expect(tiles(waiting.page)).toHaveCount(2);
  await expect(tiles(host.page)).toHaveCount(2);

  for (const u of [host, turnedAway, waiting]) await u.context.close();
});

test('a host who arrives later sees who is already asking', async ({ browser }) => {
  const room = randomRoom();
  const first = await newUser(browser, { preferences: noMedia });
  await joinCall(first.page, room, 'Hal', { key: needKey() });
  await first.page.getByRole('button', { name: 'People' }).click();
  await first.page.getByRole('button', { name: 'Lock room' }).click();
  await expect(first.page.getByRole('button', { name: 'Unlock room' })).toBeVisible();

  const guest = await newUser(browser, { preferences: noMedia });
  await openLobby(guest.page, room, 'Gus');
  await guest.page.getByRole('button', { name: 'Join call' }).click();
  await expect(guest.page.getByText('Asking to join')).toBeVisible();

  const second = await newUser(browser, { preferences: noMedia });
  await joinCall(second.page, room, 'Hana', { key: needKey(), count: 2 });
  await second.page.getByRole('button', { name: 'People' }).click();
  await second.page.getByRole('button', { name: 'Let Gus in' }).click();
  await expect(tiles(guest.page)).toHaveCount(3);

  for (const u of [first, guest, second]) await u.context.close();
});
