// The recruiter demo as a visitor sees it (FR-17, SEC-33), against the Vercel entry in demo mode.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { admit, confirmedBed, owner, resetDb, resetDemoWard, serverBoard, staffMenu, startDemo, stopApi, swReady, tab } from './support.ts';

test.beforeEach(startDemo);
test.afterAll(async () => {
  await stopApi();
  await resetDb(); // the other specs share this database; the cascade must also clear the demo's branding
  expect((await owner.pool.query('SELECT 1 FROM ward_settings')).rowCount).toBe(0);
});

type TryAs = 'nurse' | 'charge nurse' | 'admin';
const tryAs = (page: Page, role: TryAs) => page.getByRole('button', { name: `Try as ${role}`, exact: true });

async function enter(page: Page, role: TryAs): Promise<void> {
  await tryAs(page, role).click();
  await expect(page.getByRole('heading', { name: 'Beds', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Bed 1, .*, in bed .*, confirmed$/ })).toBeVisible(); // the ward's log has arrived
}

/** Records if the page ever shows one of these texts, even for a moment. Call before the first page.goto. */
async function watchFor(page: Page, texts: string[]): Promise<() => Promise<string[]>> {
  await page.addInitScript((wanted) => {
    const seen = new Set<string>();
    Object.assign(window, { seenTexts: seen });
    new MutationObserver(() => {
      for (const t of wanted) if (document.body?.textContent?.includes(t)) seen.add(t);
    }).observe(document, { childList: true, subtree: true, characterData: true });
  }, texts);
  return () => page.evaluate(() => [...(window as unknown as { seenTexts: Set<string> }).seenTexts]);
}

test('a new visitor lands on the Try-as buttons, and each role reaches the board with its own side rail', async ({ page }) => {
  const seen = await watchFor(page, ['Tablet name', 'Waiting for approval', 'Try the demo']);
  await page.goto('/');
  for (const [role, staffId, rail] of [
    ['nurse', 'S-0903', ['Board', 'Unplaced', 'My changes']],
    ['charge nurse', 'S-0902', ['Board', 'Unplaced', 'My changes', 'Conflicts (0)', 'More', 'Recovery', 'Audit']],
    ['admin', 'S-0901', ['Board', 'Unplaced', 'My changes', 'Conflicts (0)', 'More', 'Recovery', 'Audit', 'Admin']],
  ] as const) {
    await enter(page, role);
    await expect(page.getByRole('button', { name: staffId, exact: true })).toBeVisible();
    const nav = page.getByRole('navigation', { name: 'Screens' });
    const closed = nav.getByRole('button', { name: 'More', exact: true, expanded: false });
    if (role !== 'nurse' && (await closed.isVisible())) await closed.click(); // it stays open for the next role
    await expect.poll(async () => (await nav.getByRole('button').allTextContents()).map((t) => t.replace(/^\S+ /, ''))).toEqual(rail); // without the icon
    await staffMenu(page, 'Sign out');
  }
  await expect(tryAs(page, 'nurse')).toBeVisible();
  expect(await seen()).toEqual(['Try the demo']); // never the ward's set-up; the third text proves the watch works
});

test('Go offline: changes stay on each side of the switch until the tablet is back online', async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  const b = await (await browser.newContext()).newPage();
  for (const [page, role] of [[a, 'nurse'], [b, 'charge nurse']] as const) {
    await page.goto('/');
    await enter(page, role);
  }
  await a.getByRole('button', { name: 'Go offline' }).click();
  await expect(a.getByRole('button', { name: 'Go back online' })).toBeVisible();
  const calls: string[] = [];
  a.on('request', (r) => r.url().includes('/api/') && calls.push(r.url()));

  await admit(a, 3, 'Imani Calloway');
  const waiting = a.getByRole('button', { name: /^Bed 3, Imani Calloway, not sent/ });
  await expect(waiting.getByText('Not sent')).toBeVisible();
  await expect(a.getByText('Offline · 1 not sent')).toBeVisible();

  await admit(b, 5, 'Rowan Ashby');
  await expect(b.getByRole('button', { name: confirmedBed(5, 'Rowan Ashby') })).toBeVisible();
  await a.waitForTimeout(1500); // several stream polls: long enough for either change to cross if it could
  await expect(b.getByRole('button', { name: 'Bed 3, empty' })).toBeVisible();
  await expect(a.getByRole('button', { name: 'Bed 5, empty' })).toBeVisible();
  await expect(waiting).toBeVisible();
  expect(calls).toEqual([]);

  await a.getByRole('button', { name: 'Go back online' }).click();
  await expect(a.getByText('Online · all sent')).toBeVisible({ timeout: 20_000 });
  for (const page of [a, b])
    for (const card of [confirmedBed(3, 'Imani Calloway'), confirmedBed(5, 'Rowan Ashby')])
      await expect(page.getByRole('button', { name: card })).toBeVisible({ timeout: 20_000 });
  await a.context().close();
  await b.context().close();
});

test('an admin cannot disable a staff member (SEC-33)', async ({ page }) => {
  await page.goto('/');
  await enter(page, 'admin');
  await tab(page, 'Admin');
  const nurse = page.getByRole('listitem').filter({ hasText: 'S-0903' });
  await nurse.getByRole('button', { name: 'Disable' }).click();
  await expect(page.getByText('Not available in the demo')).toBeVisible();
  await expect(nurse.getByRole('button', { name: 'Disable' })).toBeVisible();
  const { rows } = await owner.pool.query(`SELECT status FROM staff WHERE staff_id = 'S-0903'`);
  expect(rows).toEqual([{ status: 'active' }]);
});

test('an admin cannot change the ward settings (SEC-33)', async ({ page }) => {
  await page.goto('/');
  await enter(page, 'admin');
  await tab(page, 'Admin');
  const save = page.getByRole('button', { name: 'Save ward settings' });
  await save.click();
  await expect(page.locator('form').filter({ has: save }).getByText('Not available in the demo')).toBeVisible();
  await expect(page.getByText('Online · all sent')).toBeVisible(); // nothing is left waiting on the tablet
});

test('after the nightly reset a returning browser sets itself up again', async ({ context }) => {
  const before = await context.newPage();
  await before.goto('/');
  await enter(before, 'nurse');
  await admit(before, 3, 'Imani Calloway');
  await expect(before.getByRole('button', { name: confirmedBed(3, 'Imani Calloway') })).toBeVisible();
  await before.close();

  await resetDemoWard();
  const page = await context.newPage();
  await page.goto('/');
  // The tap finds that the server forgot this tablet; the page reloads itself, enrols again and finishes the sign-in
  // the visitor asked for, so one tap is enough (a second tap used to be needed).
  let loads = 0;
  page.on('load', () => loads++);
  // Not the first button, so a build that ignored the tapped role and signed in with a default would fail here.
  await tryAs(page, 'charge nurse').click();
  await expect(page.getByRole('heading', { name: 'Beds', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'S-0902', exact: true })).toBeVisible(); // the charge nurse, as tapped
  await expect(page.getByRole('button', { name: /^Bed 1, .*, in bed .*, confirmed$/ })).toBeVisible();
  await page.waitForTimeout(1500); // a second recovery reload, if there were one, would happen in this time
  expect(loads).toBe(1); // exactly one recovery reload, never a loop
  await expect(page.getByRole('button', { name: 'Bed 3, empty' })).toBeVisible(); // yesterday's change is gone
  await admit(page, 5, 'Rowan Ashby');
  await expect(page.getByRole('button', { name: confirmedBed(5, 'Rowan Ashby') })).toBeVisible();
});

test('reloading while signed in shows the Try-as buttons, never a PIN lock, and keeps unsent changes', async ({ page }) => {
  const seen = await watchFor(page, ['Enter your PIN to continue', 'Try the demo']);
  await page.goto('/');
  await enter(page, 'nurse');
  await page.reload();
  await expect(tryAs(page, 'nurse')).toBeVisible();
  expect(await seen()).toEqual(['Try the demo']); // the watch restarts with the page

  // With no network, so the reload cannot send the change with the session it still has.
  await enter(page, 'nurse');
  await swReady(page);
  await page.context().setOffline(true);
  await admit(page, 3, 'Imani Calloway');
  await page.reload();
  await expect(tryAs(page, 'nurse')).toBeVisible();
  expect(await seen()).toEqual(['Try the demo']);
  expect((await serverBoard()).beds.B03?.status).toBe('empty');
  await page.context().setOffline(false);
  await enter(page, 'nurse');
  await expect(page.getByRole('button', { name: confirmedBed(3, 'Imani Calloway') })).toBeVisible({ timeout: 20_000 });
});

/** The demo line and the switch stay in view, also after scrolling to the end of the screen. */
async function expectDemoBar(page: Page): Promise<void> {
  await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
  const bar = page.getByRole('region', { name: 'Demo' });
  await expect(bar.getByText('Demo · synthetic data · resets every night')).toBeInViewport();
  await expect(bar.getByRole('button', { name: /^Go (offline|back online)$/ })).toBeInViewport();
}

test('the demo line and the offline switch are on every screen', async ({ page }) => {
  await page.goto('/');
  await expect(tryAs(page, 'admin')).toBeVisible();
  await expectDemoBar(page);
  await enter(page, 'admin');
  await expectDemoBar(page);
  for (const screen of ['Unplaced', 'My changes', 'Conflicts', 'Recovery', 'Audit', 'Admin']) {
    await tab(page, screen);
    await expectDemoBar(page);
  }
});

test('small screens: the bed sheet can be closed and the demo bar does not cover the header', async ({ page }) => {
  await page.goto('/');
  await enter(page, 'nurse');
  await page.setViewportSize({ width: 844, height: 390 }); // a phone on its side
  await page.getByRole('button', { name: /^Bed 1, / }).click();
  const close = page.getByRole('dialog').getByRole('button', { name: 'Close' });
  await expect(close).toBeInViewport({ ratio: 1 });
  await close.click(); // also fails if something covers it
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await page.setViewportSize({ width: 320, height: 640 });
  for (const y of [0, 300]) {
    await page.evaluate((top) => scrollTo(0, top), y);
    const gap = async () => {
      const [bar, header] = await Promise.all([page.getByRole('region', { name: 'Demo' }).boundingBox(), page.getByRole('banner').boundingBox()]);
      return bar && header ? header.y - (bar.y + bar.height) : NaN;
    };
    await expect.poll(gap, `space between the demo bar and the header, scrolled ${y} px`).toBeGreaterThanOrEqual(-0.5); // sub-pixel rounding
  }
});

test('A11Y-01: axe finds no serious or critical issue on demo sign-in or the offline board', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'the DOM is the same in every browser; one engine is enough for axe');
  const axe = async () => {
    const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
    return r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
  };
  await page.goto('/');
  await expect(tryAs(page, 'nurse')).toBeVisible();
  expect(await axe()).toEqual([]);
  await enter(page, 'nurse');
  await page.getByRole('button', { name: 'Go offline' }).click();
  await admit(page, 3, 'Imani Calloway');
  expect(await axe()).toEqual([]);
});

const focusLost = (page: Page) => page.evaluate(() => !document.activeElement || document.activeElement === document.body);

/** Tab (or Shift+Tab) until `name` has focus, checking that every stop shows a focus ring (WCAG 2.4.7). */
async function tabTo(page: Page, name: string, key: 'Tab' | 'Shift+Tab' = 'Tab'): Promise<void> {
  const target = page.getByRole('button', { name, exact: true });
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press(key);
    if (await focusLost(page)) continue; // past the last control, before starting again from the top
    const { text, ring } = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement;
      const s = getComputedStyle(el);
      return { text: el.textContent, ring: s.outlineStyle !== 'none' && s.outlineWidth !== '0px' };
    });
    expect(ring, `focus ring on "${text}"`).toBe(true);
    if (await target.evaluate((el) => el === document.activeElement)) return;
  }
  throw new Error(`${key} never reached ${name}`);
}

test('keyboard only: sign in, go offline and back, sign out, without losing focus (NFR-A11y)', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', 'WebKit does not Tab to buttons unless the macOS "keyboard navigation" setting is on');
  await page.goto('/');
  await expect(tryAs(page, 'nurse')).toBeVisible();
  await tabTo(page, 'Try as nurse');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Beds', exact: true })).toBeVisible();
  await expect.soft.poll(() => focusLost(page), 'focus lost to the page body after sign-in').toBe(false);

  await tabTo(page, 'Go offline', 'Shift+Tab'); // it is above the board, and Firefox does not wrap at the last control
  await page.keyboard.press('Enter');
  const on = page.getByRole('button', { name: 'Go back online' });
  await expect(on).toBeFocused();
  await page.waitForTimeout(700); // past the double-tap guard
  await page.keyboard.press('Space');
  const off = page.getByRole('button', { name: 'Go offline' });
  await expect(off).toBeFocused();

  await tabTo(page, 'S-0903');
  await page.keyboard.press('Enter');
  await tabTo(page, 'Sign out');
  await page.keyboard.press('Enter');
  await expect(tryAs(page, 'nurse')).toBeVisible();
  await expect.soft.poll(() => focusLost(page), 'focus lost to the page body after sign-out').toBe(false);
});
