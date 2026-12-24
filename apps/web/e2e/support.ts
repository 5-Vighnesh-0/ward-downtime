// E2E helpers: database reset, the ward server as a child process, and tablets set up through the real screens.
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, type Browser, type Page } from '@playwright/test';
import { readEntries } from '@wdb/server/src/entries.ts';
import { replay } from '@wdb/shared';
import { addStaffMember, approveDevice } from '@wdb/server/src/admin.ts';
import { createDb } from '@wdb/server/src/db.ts';
import type { Role } from '@wdb/shared';
import { copy } from '../src/copy.en.ts';

export const ADMIN_URL = 'postgres://wdb_owner@127.0.0.1:55432/wdb_test';
export const OWNER_URL = 'postgres://wdb_owner@127.0.0.1:55432/wdb_e2e';
const APP_URL = 'postgres://wdb_app@127.0.0.1:55432/wdb_e2e';
export const PIN = '482913'; // same synthetic test PIN as the unit tests
const API_PORT = 3100;

export const owner = createDb(OWNER_URL);

export async function resetDb(): Promise<void> {
  await owner.pool.query('TRUNCATE events, audit_log, sessions, devices, staff RESTART IDENTITY CASCADE');
  await owner.pool.query(`UPDATE log_head SET last_seq = 0, last_hash = decode(repeat('00', 32), 'hex')`);
}

let api: ChildProcess | null = null;

/** Starts `node apps/server/src/main.ts`, the same entry point as production, and waits until it listens. */
export async function startApi(): Promise<void> {
  if (api) return;
  await launch('../../server/src/main.ts', { DATABASE_URL: APP_URL });
}

async function launch(entry: string, env: Record<string, string>): Promise<void> {
  const child = spawn(process.execPath, [fileURLToPath(new URL(entry, import.meta.url))], {
    env: { ...process.env, WDB_ORIGIN: 'https://localhost:4173', PORT: String(API_PORT), ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  api = child;
  await new Promise<void>((resolve, reject) => {
    child.stdout?.on('data', (d: Buffer) => String(d).includes('listening') && resolve());
    child.on('exit', (code) => reject(new Error(`api exited ${code}`)));
  });
}

const CRON_SECRET = 'e2e-only-not-a-secret'; // throwaway: this server only listens on localhost during the tests

/** FR-17: a freshly started recruiter demo (so its request counts start at 0) with the demo ward loaded. */
export async function startDemo(): Promise<void> {
  await stopApi();
  await resetDb(); // the reset refuses a database in use that is not the demo (SEC-33)
  await launch('./demo-server.ts', {
    DATABASE_URL: OWNER_URL, // like Neon's; the entry swaps in wdb_app for requests
    DATABASE_URL_UNPOOLED: OWNER_URL,
    WDB_APP_PASSWORD: 'unused', // the test database trusts localhost
    WDB_DEMO: '1',
    WDB_WARD_NAME: 'Demo Ward',
    VERCEL_ENV: 'production', // the reset route exists only there
    CRON_SECRET,
    WDB_STREAM_POLL_MS: '200',
  });
  await resetDemoWard();
}

/** Runs the nightly reset through its real route. */
export async function resetDemoWard(): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${API_PORT}/api/v1/cron/reset`, { headers: { authorization: `Bearer ${CRON_SECRET}` } }); // nosemgrep: typescript.react.security.react-insecure-request.react-insecure-request -- test traffic to 127.0.0.1; the server is plain HTTP behind Caddy by design
  if (!res.ok) throw new Error(`demo reset answered ${res.status}: ${await res.text()}`);
}

export async function stopApi(): Promise<void> {
  const child = api;
  api = null;
  if (!child || child.exitCode !== null) return;
  await new Promise((r) => (child.once('exit', r), child.kill('SIGTERM')));
}

let staffSeq = 0;

/** Enroll in the UI, approve (bootstrap path), sign in with a new staff member. Leaves the page on the board. */
export async function setUpTablet(page: Page, role: Role = 'admin', label = 'Test tablet'): Promise<string> {
  const staffId = `S-${String(++staffSeq).padStart(4, '0')}`;
  await addStaffMember(owner.db, { staffId, role, displayName: `Test ${staffId}`, pin: PIN });
  await page.goto('/');
  await page.getByLabel('Tablet name').fill(label);
  const ask = page.getByRole('button', { name: 'Ask to join the ward board' });
  const shown = page.getByText(/^[0-9A-Z]{4} [0-9A-Z]{4} [0-9A-Z]{4}$/);
  await ask.click();
  // Rarely (WebKit) the request fails right after the per-test server restart and the screen says so; a nurse taps again.
  await expect(async () => {
    if (await page.getByText(copy.needsServer).isVisible()) await ask.click();
    await expect(shown).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 45_000 });
  const code = (await shown.textContent())?.replace(/ /g, '');
  const { rows } = await owner.pool.query('SELECT device_id FROM devices WHERE fingerprint = $1', [code]);
  await approveDevice(owner.db, rows[0].device_id);
  await signIn(page, staffId);
  return staffId;
}

export async function signIn(page: Page, staffId: string): Promise<void> {
  // Re-fill until it sticks: right after approval the screen can re-render under a test-speed fill.
  await expect(async () => {
    await page.getByLabel('Staff ID').fill(staffId, { timeout: 15_000 });
    await expect(page.getByLabel('Staff ID')).toHaveValue(staffId, { timeout: 500 });
  }).toPass({ timeout: 20_000 });
  await page.getByLabel('PIN (6 to 8 digits)').fill(PIN);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Beds', exact: true })).toBeVisible({ timeout: 15_000 });
}

export async function unlock(page: Page): Promise<void> {
  await page.getByLabel('PIN (6 to 8 digits)').fill(PIN);
  await page.getByRole('button', { name: 'Unlock' }).click();
  await expect(page.getByRole('heading', { name: 'Beds', exact: true })).toBeVisible();
}

export async function configureBeds(page: Page, n: number): Promise<void> {
  await tab(page, 'Admin');
  await page.getByLabel('Number of beds (1 to 60)').fill(String(n));
  await page.getByRole('button', { name: 'Save ward settings' }).click();
  await page.getByRole('button', { name: 'Board', exact: true }).click();
  // Beds show once the server accepts the change; a failed push retries after up to 1, 2, 4, 8 s (§5.6), so allow a few rounds.
  await expect(page.getByRole('button', { name: `Bed ${n}, empty` })).toBeVisible({ timeout: 30_000 });
}

export async function admit(page: Page, bed: number, label: string): Promise<void> {
  await page.getByRole('button', { name: `Bed ${bed}, empty` }).click();
  await page.getByLabel('Patient name label').fill(label);
  await page.getByRole('button', { name: `Admit to bed ${bed}` }).click();
  await expect(page.getByRole('button', { name: new RegExp(`^Bed ${bed}, ${label}, `) })).toBeVisible();
}

export async function rename(page: Page, bed: number, from: string, to: string): Promise<void> {
  await page.getByRole('button', { name: new RegExp(`^Bed ${bed}, ${from}, `) }).click();
  await page.getByRole('button', { name: 'Rename' }).click();
  await page.getByLabel('Patient name label').fill(to);
  await page.getByRole('button', { name: 'Save name label' }).click();
  await expect(page.getByRole('button', { name: new RegExp(`^Bed ${bed}, ${to}, `) })).toBeVisible();
}

/** The whole name of a confirmed bed with no notes or tasks. Anchored, so it never matches "not yet confirmed". */
export const confirmedBed = (bed: number, label: string) => new RegExp(`^Bed ${bed}, ${label}, in bed (under 1 min|\\d+ (min|h|d)), confirmed$`);

/** Each bed card's accessible name, in order: the board as the user sees it. The time in bed is left out: it depends on when each tablet is read. */
export async function boardOf(page: Page): Promise<string[]> {
  const names = await page.locator('button[id^="bed-"]').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label') ?? ''));
  expect(names, 'bed cards on the board').not.toEqual([]); // two empty lists would compare as equal
  return names.map((n) => n.replace(/, in bed (under 1 min|\d+ (min|h|d))(?=, )/, ''));
}

/** Waits until the service worker controls the page, so the app shell loads offline. */
export const swReady = (page: Page) => page.evaluate(async () => !!(await navigator.serviceWorker.ready));

/** Back online, and the browser's `online` event makes the tablet send at once. */
export async function reconnect(page: Page): Promise<void> {
  await page.context().setOffline(false);
  await page.evaluate(() => dispatchEvent(new Event('online')));
  await expect(page.getByText(/· all sent$/)).toBeVisible({ timeout: 20_000 });
}

export const serverBoard = async () => replay(await readEntries(owner.db, 0, 1000));

/** A charge-capable tablet (admin) and a nurse tablet, both seeing 4 empty beds. */
export async function twoTablets(browser: Browser) {
  const a = await (await browser.newContext()).newPage();
  const b = await (await browser.newContext()).newPage();
  await setUpTablet(a, 'admin', 'Tablet A');
  await configureBeds(a, 4);
  await setUpTablet(b, 'nurse', 'Tablet B');
  await expect(b.getByRole('button', { name: 'Bed 4, empty' })).toBeVisible();
  return { a, b };
}


/** Opens a screen from the side rail, opening "More" first for Recovery, Audit and Admin. */
export async function tab(page: Page, name: string): Promise<void> {
  const nav = page.getByRole('navigation', { name: 'Screens' });
  const button = nav.getByRole('button', { name: new RegExp(`^${name}`) });
  await expect(async () => {
    if (!(await button.isVisible())) await nav.getByRole('button', { name: 'More', exact: true }).click(); // Recovery, Audit, Admin
    await button.click();
    await expect(button.locator('[aria-current="page"]')).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 10_000 });
}

/** Opens the staff menu in the top bar and taps Lock or Sign out. */
export async function staffMenu(page: Page, item: 'Lock' | 'Sign out'): Promise<void> {
  await page.getByRole('button', { name: /^S-\d{4}$/ }).click();
  await page.getByRole('button', { name: item, exact: true }).click();
}
