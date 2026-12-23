// The board's overview row, tile details and font (spec 2026-12-22 §1, §2, §4, §5; FR-1, FR-10, FR-15, NFR-A11y).
import { expect, test, type Locator, type Page } from '@playwright/test';
import { admit, configureBeds, reconnect, resetDb, setUpTablet, startApi, stopApi, swReady, tab, twoTablets, unlock } from './support.ts';

test.beforeEach(async () => {
  await stopApi();
  await resetDb();
  await startApi();
});
test.afterAll(stopApi);

const overview = (page: Page) => page.getByRole('region', { name: 'Ward overview' });
const button = (page: Page, name: string) => overview(page).getByRole('button', { name, exact: true });
const tiles = (page: Page) => page.locator('button[id^="bed-"]');
const activity = (page: Page) => overview(page).getByRole('listitem');
const background = (l: Locator) => l.evaluate((el) => getComputedStyle(el).backgroundColor);
const pastGuard = (page: Page) => page.waitForTimeout(700); // Button ignores a second tap within 600 ms

/** hh:mm half an hour ago on this machine's clock; just after midnight, 00:00. */
const halfHourAgo = () => {
  const t = new Date(Date.now() - 30 * 60_000);
  return t.getDate() === new Date().getDate() ? t.toTimeString().slice(0, 5) : '00:00';
};

/** Turns a filter on, checks it leaves exactly these tiles, then taps it again and checks every tile is back. */
async function expectFilter(page: Page, name: string, only: RegExp[], all: number): Promise<void> {
  const toggle = button(page, name);
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(tiles(page)).toHaveText(only);
  await pastGuard(page);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(tiles(page)).toHaveCount(all);
  await pastGuard(page);
}

test('"free beds" filters the empty beds, looks different while on, and clears on a second tap (FR-1)', async ({ page }) => {
  await setUpTablet(page);
  await configureBeds(page, 4);
  await expect(overview(page).getByText('Nothing needs attention')).toBeVisible();
  await admit(page, 1, 'Rowan Ashby');
  await expect(overview(page).getByText('25% full')).toBeVisible();
  await expect(overview(page).getByText('1 of 4 beds')).toBeVisible();

  const free = button(page, '3 free beds');
  const off = await background(free);
  await free.click();
  await expect(free).toHaveAttribute('aria-pressed', 'true');
  await expect(tiles(page)).toHaveText([/^Bed 2\b/, /^Bed 3\b/, /^Bed 4\b/]);
  const on = await background(free);
  expect(on).not.toBe(off);
  expect(on).not.toBe(await background(button(page, 'My changes'))); // nor like a button that is not on
  await pastGuard(page);
  await free.click();
  await expect(free).toHaveAttribute('aria-pressed', 'false');
  await expect(tiles(page)).toHaveCount(4);
  expect(await background(free)).toBe(off);
});

test('late tasks, conflict and not sent each filter their beds; "waiting for a bed" opens Unplaced (FR-1, FR-10, FR-15)', async ({ browser }) => {
  const { a, b } = await twoTablets(browser);
  await a.getByRole('button', { name: 'Bed 2, empty' }).click();
  await a.getByRole('button', { name: 'Add a task' }).click();
  await a.getByLabel('New task').fill('Bed needs cleaning');
  await a.getByLabel('Due at (optional)').fill(halfHourAgo());
  await a.getByRole('button', { name: 'Add task' }).click();
  await a.keyboard.press('Escape');

  await a.context().setOffline(true);
  await b.context().setOffline(true);
  await admit(a, 4, 'Imani Calloway');
  await admit(b, 4, 'Rowan Ashby');
  await reconnect(a);
  await reconnect(b);
  await expect(button(a, '1 conflict')).toBeVisible({ timeout: 20_000 });
  await a.context().setOffline(true);
  await admit(a, 1, 'Mira Holt');

  await expectFilter(a, '1 late task', [/^Bed 2\b/], 4);
  await expectFilter(a, '1 conflict', [/^Bed 4\b/], 4);
  await expectFilter(a, '1 not sent', [/^Bed 1\b/], 4);

  // One filter at a time: another toggle replaces the first.
  await button(a, '1 conflict').click();
  await button(a, '1 late task').click();
  await expect(button(a, '1 conflict')).toHaveAttribute('aria-pressed', 'false');
  await expect(tiles(a)).toHaveText([/^Bed 2\b/]);
  await reconnect(a);

  await expect(button(a, 'No one waiting')).toBeVisible();
  await tab(a, 'Conflicts');
  await a.getByRole('button', { name: 'Keep Imani Calloway' }).click();
  await a.getByRole('dialog').getByRole('button', { name: 'Keep Imani Calloway' }).click();
  await expect(a.getByText(/^No conflicts\./)).toBeVisible();
  await tab(a, 'Board');
  await button(a, '1 waiting for a bed').click();
  await expect(a.getByRole('button', { name: 'Admit Rowan Ashby to a bed' })).toBeVisible();
  await a.context().close();
  await b.context().close();
});

test('recent activity shows a new admit at the top, "Not sent" while offline, and opens My changes; tiles show initials and time in bed (FR-1, FR-10)', async ({ browser }) => {
  const { a, b } = await twoTablets(browser);
  await admit(a, 1, 'Rowan Ashby');
  for (const p of [a, b]) await expect(activity(p).first()).toHaveText(/^Bed 1 · Rowan A\. admitted · just now · S-\d{4}$/);

  const tile = a.getByRole('button', { name: /^Bed 1, Rowan Ashby, confirmed, in bed / });
  await expect(tile).toBeVisible();
  await expect(tile.getByText('RA', { exact: true })).toBeVisible();
  await expect(tile.getByText(/^In bed (just now|\d+ min)$/)).toBeVisible();

  await a.context().setOffline(true);
  await admit(a, 2, 'Imani Calloway');
  await expect(activity(a).first()).toHaveText(/^Bed 2 · Imani C\. admitted · Not sent · S-\d{4}$/);
  await expect(activity(a).nth(1)).toHaveText(/^Bed 1 · Rowan A\. admitted/);
  await reconnect(a);
  for (const p of [a, b]) await expect(activity(p).first()).toHaveText(/^Bed 2 · Imani C\. admitted · just now/, { timeout: 20_000 });

  await button(a, 'My changes').click();
  await expect(a.getByRole('heading', { level: 1, name: 'My changes' })).toBeVisible();
  await a.context().close();
  await b.context().close();
});

test('a bed with an unsent discharge counts as full until the ward server confirms it (FR-1, FR-10)', async ({ page }) => {
  await setUpTablet(page);
  await configureBeds(page, 2);
  await admit(page, 1, 'Rowan Ashby');
  await expect(page.getByRole('button', { name: 'Bed 1, Rowan Ashby, confirmed' })).toBeVisible();

  await page.context().setOffline(true);
  await page.getByRole('button', { name: 'Bed 1, Rowan Ashby, confirmed' }).click();
  await page.getByRole('button', { name: 'Discharge' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Discharge' }).click();
  await expect(page.getByRole('button', { name: 'Bed 1, Rowan Ashby, not sent: move or discharge' })).toBeVisible();
  await expect(overview(page).getByText('50% full')).toBeVisible();
  await expect(button(page, '1 free bed')).toBeVisible();
  await expect(page.getByRole('heading', { name: /1 of 2 full$/ })).toBeVisible(); // the bay agrees

  await reconnect(page);
  await expect(overview(page).getByText('0% full', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(button(page, '2 free beds')).toBeVisible();
  await expect(page.getByRole('heading', { name: /0 of 2 full$/ })).toBeVisible();
});

test('the font comes from the app, and the board renders in it with no network (NFR-A11y)', async ({ page, baseURL }) => {
  const fonts: string[] = [];
  page.on('response', (r) => r.url().includes('.woff2') && r.ok() && fonts.push(r.url()));
  /** Font faces of the board's font that load now; an unreachable file rejects. */
  const loads = () => page.evaluate(async () => (await Promise.all(['400', '700'].map((w) => document.fonts.load(`${w} 18px "Atkinson Hyperlegible"`)))).flat().map((f) => f.status));
  const family = () => page.evaluate(() => getComputedStyle(document.querySelector('main') as HTMLElement).fontFamily);

  await setUpTablet(page);
  await configureBeds(page, 2);
  await admit(page, 1, 'Rowan Ashby');
  expect(await family()).toMatch(/^["']?Atkinson Hyperlegible/);
  expect(await loads()).toEqual(['loaded', 'loaded']);
  expect(fonts.length).toBeGreaterThan(0);
  for (const url of fonts) expect(new URL(url).origin).toBe(new URL(baseURL ?? '').origin);

  await swReady(page);
  await page.context().setOffline(true);
  await page.reload();
  await unlock(page);
  await expect(overview(page)).toBeVisible();
  await expect(page.getByRole('button', { name: /^Bed 1, Rowan Ashby, / })).toBeVisible();
  expect(await family()).toMatch(/^["']?Atkinson Hyperlegible/);
  expect(await loads()).toEqual(['loaded', 'loaded']);
});
