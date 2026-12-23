import { expect, test } from '@playwright/test';
import {
  guestGrant,
  hostAction,
  identitiesIn,
  joinCall,
  needKey,
  newUser,
  noMedia,
  openLobby,
  randomRoom,
  replayGrant,
  roomNames,
  tiles,
  tokenIdentity,
} from './helpers';

// A join token outlives the moment it was issued. These check that what a
// host does afterwards still holds against someone who kept their token and
// joins with it later.

test('a token issued before the room was locked does not get in', async ({ browser }) => {
  const room = randomRoom();
  const host = await newUser(browser, { preferences: noMedia });
  await joinCall(host.page, room, 'Hal', { key: needKey() });

  const grant = await guestGrant(room, 'Early');
  expect(await hostAction(room, 'lock', { locked: true })).toBe(204);

  const intruder = await newUser(browser, { preferences: noMedia });
  await replayGrant(intruder.page, grant);
  await openLobby(intruder.page, room, 'Early');
  await intruder.page.getByRole('button', { name: 'Join call' }).click();
  await expect(intruder.page.getByRole('alert')).toBeVisible({ timeout: 15_000 });
  const present = await identitiesIn(room);
  expect(present).toHaveLength(1); // the host
  expect(present).not.toContain(tokenIdentity(grant.token));
  await expect(tiles(host.page)).toHaveCount(1);
  await intruder.context.close();
  await host.context.close();
});

test('a removed guest cannot come back with the same token', async ({ browser }) => {
  const room = randomRoom();
  const host = await newUser(browser, { preferences: noMedia });
  await joinCall(host.page, room, 'Hal', { key: needKey() });

  const grant = await guestGrant(room, 'Gone');
  const identity = tokenIdentity(grant.token);
  const guest = await newUser(browser, { preferences: noMedia });
  await replayGrant(guest.page, grant);
  await joinCall(guest.page, room, 'Gone', { count: 2 });
  expect(await hostAction(room, 'kick', { identity })).toBe(204);
  await expect(tiles(host.page)).toHaveCount(1);

  await guest.page.reload();
  await openLobby(guest.page, room, 'Gone');
  await guest.page.getByRole('button', { name: 'Join call' }).click();
  await expect(guest.page.getByRole('alert')).toBeVisible({ timeout: 15_000 });
  const present = await identitiesIn(room);
  expect(present).toHaveLength(1); // the host
  expect(present).not.toContain(identity);
  await expect(tiles(host.page)).toHaveCount(1);
  await guest.context.close();
  await host.context.close();
});

test('an ended call cannot be restarted with an old token', async ({ browser }) => {
  const room = randomRoom();
  const host = await newUser(browser, { preferences: noMedia });
  await joinCall(host.page, room, 'Hal', { key: needKey() });

  const grant = await guestGrant(room, 'Late');
  expect(await hostAction(room, 'end')).toBe(204);
  await host.context.close();
  await expect.poll(roomNames).not.toContain(room);

  const late = await newUser(browser, { preferences: noMedia });
  await replayGrant(late.page, grant);
  await openLobby(late.page, room, 'Late');
  await late.page.getByRole('button', { name: 'Join call' }).click();
  await expect(late.page.getByRole('alert')).toBeVisible();
  expect(await roomNames()).not.toContain(room);
  await late.context.close();
});
