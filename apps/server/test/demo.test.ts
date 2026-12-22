// FR-17, SEC-33: demo mode safeguards.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { createDb } from '../src/db.ts';
import { addDevice, addStaff, APP_URL, CSRF, ORIGIN, OWNER_URL, reset, sessionCookie } from './support.ts';

const owner = new pg.Pool({ connectionString: OWNER_URL });
const app_ = createDb(APP_URL);
afterAll(async () => {
  await app_.pool.end();
  await owner.end();
});
beforeEach(() => reset(owner));

describe('demo mode start-up (SEC-33)', () => {
  it('refuses to start unless the ward name starts with "Demo"', () => {
    expect(() => buildApp(app_.db, { origin: ORIGIN, demo: true, ward: 'Ward 7' })).toThrow(/Demo/);
    expect(() => buildApp(app_.db, { origin: ORIGIN, demo: true, ward: null })).toThrow(/Demo/);
    expect(() => buildApp(app_.db, { origin: ORIGIN, demo: true, ward: 'Demo Ward' })).not.toThrow();
  });
});

const BLOCKED: [string, string, (id: string) => object][] = [
  ['POST', '/api/v1/admin/devices/00000000-0000-4000-8000-000000000000/revoke', () => ({})],
  ['PATCH', '/api/v1/admin/staff/S-0002', () => ({ status: 'disabled' })],
  ['PUT', '/api/v1/admin/branding', () => ({ hospitalName: 'X', accent: '#1d4ed8', bays: null })],
  ['POST', '/api/v1/recovery/queue-import', (id) => ({ deviceId: id, events: [] })],
  ['POST', '/api/v1/recovery/end', () => ({})],
];

describe('blocked actions (SEC-33)', () => {
  it('refuses actions that could lock other visitors out, only in demo mode', async () => {
    for (const demo of [true, false]) {
      const app = buildApp(app_.db, { origin: ORIGIN, demo, ward: 'Demo Ward' });
      await app.ready();
      try {
        await reset(owner);
        const d = await addDevice(app_.pool);
        await addStaff(app_.pool, 'S-0001', 'admin');
        await addStaff(app_.pool, 'S-0002', 'nurse');
        const cookie = await sessionCookie(app_.pool, 'S-0001', d.deviceId);
        for (const [method, url, body] of BLOCKED) {
          const r = await app.inject({ method: method as 'POST', url, headers: { ...CSRF, cookie }, payload: body(d.deviceId) });
          if (demo) expect([url, r.statusCode, r.json().error.code]).toEqual([url, 403, 'DEMO_BLOCKED']);
          else expect([url, r.statusCode === 403 && r.json().error?.code === 'DEMO_BLOCKED']).toEqual([url, false]);
        }
        const logo = await app.inject({ method: 'PUT', url: '/api/v1/admin/branding/logo', headers: { ...CSRF, cookie, 'content-type': 'image/png' }, payload: Buffer.from([0x89, 0x50]) });
        expect(logo.statusCode === 403 && logo.json().error.code === 'DEMO_BLOCKED').toBe(demo);
      } finally {
        await app.close();
      }
    }
  });
});
