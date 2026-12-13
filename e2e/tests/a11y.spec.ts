import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { joinCall, needKey, newUser, noMedia, openLobby, randomRoom } from './helpers';

/** Fails on any WCAG 2.2 A or AA violation axe can find on the page as it stands. */
async function expectAccessible(page: Page, state: string): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    // Live camera frames vary, so their contrast with tile labels is checked by design, not here.
    .exclude('video')
    .analyze();
  const found = results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
  expect(found, `${state} has accessibility problems`).toEqual([]);
}

test('the start page, lobby and call meet WCAG 2.2 AA as far as axe can tell', async ({ browser }) => {
  const room = randomRoom();
  const host = await newUser(browser, { preferences: noMedia });
  const guest = await newUser(browser, { preferences: noMedia });
  const page = host.page;

  await page.goto('/');
  await expectAccessible(page, 'the start page');

  await openLobby(page, room, 'Hal');
  await page.getByText('Camera and microphone').click();
  await expectAccessible(page, 'the lobby');

  await joinCall(page, room, 'Hal', { key: needKey() });
  await expectAccessible(page, 'a call alone');
  await joinCall(guest.page, room, 'Gus', { count: 2 });
  await guest.page.keyboard.press('h');
  for (const panel of ['People', 'Chat', 'Settings']) {
    await page.getByRole('button', { name: new RegExp(`^${panel}`) }).click();
    await expectAccessible(page, `the call with ${panel} open`);
  }
  await page.keyboard.press('?');
  await expectAccessible(page, 'the shortcuts dialog');

  for (const u of [host, guest]) await u.context.close();
});
