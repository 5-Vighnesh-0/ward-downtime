// The board's overview row, tile details and font (spec 2026-12-22 §1, §2, §4, §5; FR-1, FR-10, FR-15, NFR-A11y).
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { admit, configureBeds, confirmedBed, reconnect, rename, resetDb, setUpTablet, startApi, stopApi, swReady, tab, twoTablets, unlock } from './support.ts';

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

/** Adds a task that is already late, and optionally a handoff note, through the bed's panel. */
async function lateTask(page: Page, bed: number, note?: string): Promise<void> {
  await page.getByRole('button', { name: new RegExp(`^Bed ${bed}, `) }).click();
  if (note) {
    await page.getByRole('group', { name: 'Show' }).getByRole('button', { name: /^Notes/ }).click();
    await page.getByRole('button', { name: 'Add a note' }).click();
    await page.getByLabel('New handoff note').fill(note);
    await page.getByRole('button', { name: 'Add note' }).click();
    await expect(page.getByText(note)).toBeVisible();
    await page.getByRole('group', { name: 'Show' }).getByRole('button', { name: /^Tasks/ }).click();
  }
  await page.getByRole('button', { name: 'Add a task' }).click();
  await page.getByLabel('New task').fill('Bed needs cleaning');
  await page.getByLabel('Due at (optional)').fill(halfHourAgo());
  await page.getByRole('button', { name: 'Add task' }).click();
  await expect(page.getByText(/^Bed needs cleaning · overdue since/)).toBeVisible();
  await page.keyboard.press('Escape');
}

/** Both tablets admit into bed 4 while offline, then reconnect. */
async function conflictOnBed4(a: Page, b: Page): Promise<void> {
  await a.context().setOffline(true);
  await b.context().setOffline(true);
  await admit(a, 4, 'Imani Calloway');
  await admit(b, 4, 'Rowan Ashby');
  await reconnect(a);
  await reconnect(b);
  await expect(button(a, '1 conflict')).toBeVisible({ timeout: 20_000 });
}

/** Serious and critical WCAG 2.2 A/AA violations (A11Y-01 allows none). */
async function axe(page: Page): Promise<string[]> {
  await page.evaluate(() => Promise.all(document.getAnimations().map((x) => x.finished))); // mid-fade colours would fail contrast
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  return r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

/** Tablet A offline with everything that needs attention: bed 1 not sent, bed 2 with a late task, bed 4 in conflict. */
async function attentionBoard(browser: Browser) {
  const { a, b } = await twoTablets(browser);
  await lateTask(a, 2);
  await conflictOnBed4(a, b);
  await a.context().setOffline(true);
  await admit(a, 1, 'Mira Holt');
  for (const name of ['1 late task', '1 conflict', '1 not sent']) await expect(button(a, name)).toBeVisible();
  return { a, b };
}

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
  const { a, b } = await attentionBoard(browser);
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

test('on a landscape tablet with everything needing attention, the first row of beds is fully in view (FR-1)', async ({ browser }) => {
  const { a, b } = await attentionBoard(browser);
  await a.setViewportSize({ width: 1180, height: 820 }); // iPad Air
  await expect(a.getByText(/^Working offline\./)).toBeVisible(); // the notice takes room too
  await a.evaluate(() => scrollTo(0, 0));
  for (const tile of await tiles(a).all()) await expect(tile).toBeInViewport({ ratio: 1 }); // 4 beds: one row
  const tops = await tiles(a).evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
  expect(new Set(tops).size, 'rows of beds').toBe(1);
  await a.context().close();
  await b.context().close();
});

test('A11Y-01: axe passes on tiles that combine notes, late tasks and Not sent (FR-10, FR-15, NFR-A11y)', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'the DOM is the same in every browser; one engine is enough for axe');
  await setUpTablet(page);
  await configureBeds(page, 4);
  await admit(page, 1, 'Rowan Ashby');
  await admit(page, 4, 'Imani Calloway');
  for (const bed of [1, 2, 3, 4]) await lateTask(page, bed, `Note for bed ${bed}`);
  await admit(page, 3, 'Ola Brandt'); // the note was written while bed 3 was empty, so it shows again once the bed is emptied
  await expect(page.getByText(/· all sent$/)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('button', { name: /^Bed 3, Ola Brandt, in bed [^,]+, 1 task, 1 late, confirmed$/ })).toBeVisible();

  await page.context().setOffline(true);
  await page.getByRole('button', { name: /^Bed 3, / }).click();
  await page.getByRole('button', { name: 'Discharge' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Discharge' }).click();
  await rename(page, 4, 'Imani Calloway', 'Imani C');
  for (const name of [
    /^Bed 1, Rowan Ashby, in bed [^,]+, 1 note, 1 task, 1 late, confirmed$/,
    /^Bed 2, empty, ready, 1 note, 1 task, 1 late$/,
    /^Bed 3, Ola Brandt, 1 note, not sent, 1 task, 1 late: move or discharge$/,
    /^Bed 4, Imani C, in bed [^,]+, 1 note, not sent, 1 task, 1 late, not yet confirmed by ward server$/,
  ])
    await expect(page.getByRole('button', { name })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);

  expect(await axe(page)).toEqual([]);
});

test('recent activity shows a new admit at the top, "Not sent" while offline, and opens My changes; tiles show initials and time in bed (FR-1, FR-10)', async ({ browser }) => {
  const { a, b } = await twoTablets(browser);
  await admit(a, 1, 'Rowan Ashby');
  for (const p of [a, b]) await expect(activity(p).first()).toHaveText(/^Bed 1 · Rowan A\. admitted · just now · S-\d{4}$/);

  const tile = a.getByRole('button', { name: confirmedBed(1, 'Rowan Ashby') });
  await expect(tile).toBeVisible();
  // Drawn by CSS, so they are not part of the tile's text.
  expect(await tile.locator('[data-initials]').evaluate((el) => getComputedStyle(el, '::before').content)).toBe('"RA"');
  await expect(tile.getByText(/^In bed (under 1 min|\d+ min)$/)).toBeVisible();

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
  await expect(page.getByRole('button', { name: confirmedBed(1, 'Rowan Ashby') })).toBeVisible();

  await page.context().setOffline(true);
  await page.getByRole('button', { name: confirmedBed(1, 'Rowan Ashby') }).click();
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

test('"not sent" stays as "0 not sent" while its filter is on, so it can be cleared after everything is sent (FR-1, FR-10)', async ({ page }) => {
  await setUpTablet(page);
  await configureBeds(page, 3);
  await page.context().setOffline(true);
  await admit(page, 1, 'Rowan Ashby');
  await button(page, '1 not sent').click();
  await expect(tiles(page)).toHaveText([/^Bed 1\b/]);

  await reconnect(page);
  const none = button(page, '0 not sent');
  await expect(none).toHaveAttribute('aria-pressed', 'true', { timeout: 20_000 });
  await expect(page.getByText('No beds match this filter.')).toBeVisible();
  await pastGuard(page);
  await none.click();
  await expect(tiles(page)).toHaveCount(3);
  await expect(none).toHaveCount(0);
  await expect(overview(page).getByText('Nothing needs attention')).toBeVisible();
});

test('"Keep neither" while offline: the bed says Conflict and Not sent and counts as full until the server confirms it (FR-1, FR-7, FR-10, NFR-A11y)', async ({ browser, browserName }) => {
  const { a, b } = await twoTablets(browser);
  await lateTask(a, 4, 'Note for bed 4'); // written while empty, so the tile keeps the note throughout
  await conflictOnBed4(a, b);
  await expect(a.getByRole('button', { name: 'Bed 4, conflict: 2 patients, 1 note, 1 task, 1 late, charge nurse must choose', exact: true })).toBeVisible();
  if (browserName === 'chromium') expect(await axe(a)).toEqual([]);

  await a.context().setOffline(true);
  await tab(a, 'Conflicts');
  await a.getByRole('button', { name: 'Keep neither' }).click();
  await a.getByRole('dialog').getByRole('button', { name: 'Keep neither' }).click();
  await expect(a.getByText(/^No conflicts\./)).toBeVisible();
  await tab(a, 'Board');

  const tile = a.getByRole('button', { name: 'Bed 4, conflict, 1 note, not sent, 1 task, 1 late: waiting for ward server', exact: true });
  await expect(tile).toBeVisible();
  await expect(tile).toHaveText(/^Bed 4\b.*Conflict.*1 note.*Not sent.*1 task.*1 late/);
  await expect(overview(a).getByText('25% full')).toBeVisible();
  await expect(a.getByRole('heading', { name: /1 of 4 full$/ })).toBeVisible();
  await expect(overview(a).getByRole('button', { name: /conflict/ })).toHaveCount(0);
  await expectFilter(a, '3 free beds', [/^Bed 1\b/, /^Bed 2\b/, /^Bed 3\b/], 4);
  await expectFilter(a, '1 not sent', [/^Bed 4\b/], 4);
  await tile.click();
  const panel = a.getByRole('dialog', { name: 'Bed 4: conflict' });
  await expect(panel.getByText('The bed is free once the ward server confirms it.')).toBeVisible();
  await expect(panel.getByRole('button', { name: /^(Admit|Discharge|Move bed|Choose who stays)/ })).toHaveCount(0); // nothing to do here but wait
  if (browserName === 'chromium') expect(await axe(a)).toEqual([]);
  await a.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  if (browserName === 'chromium') expect(await axe(a)).toEqual([]);

  await reconnect(a);
  await expect(a.getByRole('button', { name: 'Bed 4, empty, ready, 1 note, 1 task, 1 late', exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(button(a, '4 free beds')).toBeVisible();
  await expect(overview(a).getByText('0% full', { exact: true })).toBeVisible();
  await a.context().close();
  await b.context().close();
});

test('a long surname stays inside its tile, and the page never scrolls sideways (NFR-A11y)', async ({ page }) => {
  await setUpTablet(page);
  await configureBeds(page, 3);
  await admit(page, 1, 'Constantinopoulos');
  await admit(page, 2, 'Aleksandra Constantinopoulos');
  for (const [width, height] of [[1180, 820], [320, 640]] as const) {
    await page.setViewportSize({ width, height });
    const wide = await tiles(page).evaluateAll((els) =>
      els.flatMap((el) => {
        const column = parseFloat(getComputedStyle(el.closest('ul') as HTMLElement).gridTemplateColumns);
        const { width: tile } = el.getBoundingClientRect();
        return tile > column + 0.5 || el.scrollWidth > el.clientWidth ? [`${el.id}: tile ${tile} px, text ${el.scrollWidth} of ${el.clientWidth} px, column ${column} px`] : [];
      }),
    );
    expect(wide, `tiles too wide at ${width} px`).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `sideways scroll at ${width} px`).toBeLessThanOrEqual(0);
  }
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
