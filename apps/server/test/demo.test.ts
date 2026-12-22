// FR-17, SEC-33: demo mode safeguards.
import { PassThrough } from 'node:stream';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { createDb } from '../src/db.ts';
import { addDevice, addStaff, admitOn, APP_URL, CSRF, deviceSig, ORIGIN, OWNER_URL, reset, sessionCookie, signed } from './support.ts';

const owner = new pg.Pool({ connectionString: OWNER_URL });
const app_ = createDb(APP_URL);
afterAll(async () => {
  await app_.pool.end();
  await owner.end();
});
beforeEach(() => reset(owner));

describe('demo mode start-up (SEC-33)', () => {
  it('logs a warning, in demo mode only', async () => {
    for (const demo of [true, false]) {
      const stream = new PassThrough();
      const app = buildApp(app_.db, { origin: ORIGIN, demo, ward: 'Demo Ward', log: { level: 'warn', stream } });
      await app.close();
      const lines = String(stream.read() ?? '').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { level: number; event?: string });
      expect(lines.filter((l) => l.event === 'demo_mode').map((l) => l.level)).toEqual(demo ? [40] : []);
    }
  });

  it('refuses to start unless the ward name starts with "Demo"', () => {
    expect(() => buildApp(app_.db, { origin: ORIGIN, demo: true, ward: 'Ward 7' })).toThrow(/Demo/);
    expect(() => buildApp(app_.db, { origin: ORIGIN, demo: true, ward: null })).toThrow(/Demo/);
    expect(() => buildApp(app_.db, { origin: ORIGIN, demo: true, ward: 'Demo Ward' })).not.toThrow();
  });
});

const BLOCKED: [string, string, (id: string) => object][] = [
  ['POST', '/api/v1/admin/devices/00000000-0000-4000-8000-000000000000/revoke', () => ({})],
  ['PATCH', '/api/v1/admin/staff/S-0002', () => ({ role: 'clerk' })],
  ['PATCH', '/api/v1/admin/staff/S-0002', () => ({ pin: '135790' })],
  ['PATCH', '/api/v1/admin/staff/S-0002', () => ({ status: 'disabled' })],
  ['PUT', '/api/v1/admin/branding', () => ({ hospitalName: 'X', accent: '#1d4ed8', bays: null })],
  ['POST', '/api/v1/recovery/queue-import', (id) => ({ deviceId: id, events: [] })],
  ['POST', '/api/v1/recovery/replay', () => ({ entries: [] })],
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

  it('still lets an admin add staff in demo mode', async () => {
    const app = buildApp(app_.db, { origin: ORIGIN, demo: true, ward: 'Demo Ward' });
    try {
      const d = await addDevice(app_.pool);
      await addStaff(app_.pool, 'S-0001', 'admin');
      const cookie = await sessionCookie(app_.pool, 'S-0001', d.deviceId);
      const r = await app.inject({ method: 'POST', url: '/api/v1/admin/staff', headers: { ...CSRF, cookie }, payload: { staffId: 'S-0002', displayName: 'Test S-0002', role: 'nurse', pin: '135790' } });
      expect(r.statusCode).toBe(201);
    } finally {
      await app.close();
    }
  });
});

describe('one-tap sign-in and auto-approval (FR-17)', () => {
  it('is 404 outside demo mode', async () => {
    const app = buildApp(app_.db, { origin: ORIGIN, ward: 'Demo Ward' });
    try {
      const r = await app.inject({ method: 'POST', url: '/api/v1/demo/signin', headers: CSRF, payload: { role: 'nurse' } });
      expect(r.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('signs an active tablet in as each role, audited', async () => {
    const app = buildApp(app_.db, { origin: ORIGIN, demo: true, ward: 'Demo Ward' });
    try {
      const d = await addDevice(app_.pool);
      await addStaff(app_.pool, 'S-0901', 'admin');
      await addStaff(app_.pool, 'S-0902', 'charge');
      await addStaff(app_.pool, 'S-0903', 'nurse');
      for (const [role, staffId] of [['admin', 'S-0901'], ['charge', 'S-0902'], ['nurse', 'S-0903']] as const) {
        const r = await app.inject({
          method: 'POST',
          url: '/api/v1/demo/signin',
          headers: { ...CSRF, 'x-wdb-device-sig': deviceSig(d, 'POST', '/api/v1/demo/signin') },
          payload: { role },
        });
        expect(r.statusCode).toBe(201);
        expect(r.json()).toMatchObject({ staffId, role });
        expect(String(r.headers['set-cookie'])).toMatch(/^wdb_sid=/);
      }
      const { rows } = await owner.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'SIGNIN_OK' AND code = 'demo'");
      expect(rows[0].n).toBe(3);
      const bad = await app.inject({ method: 'POST', url: '/api/v1/demo/signin', headers: { ...CSRF, 'x-wdb-device-sig': deviceSig(d, 'POST', '/api/v1/demo/signin') }, payload: { role: 'clerk' } });
      expect(bad.statusCode).toBe(422);
      const unsigned = await app.inject({ method: 'POST', url: '/api/v1/demo/signin', headers: CSRF, payload: { role: 'nurse' } });
      expect(unsigned.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('answers 503 until the demo data is first loaded', async () => {
    const app = buildApp(app_.db, { origin: ORIGIN, demo: true, ward: 'Demo Ward' });
    try {
      const d = await addDevice(app_.pool);
      const r = await app.inject({ method: 'POST', url: '/api/v1/demo/signin', headers: { ...CSRF, 'x-wdb-device-sig': deviceSig(d, 'POST', '/api/v1/demo/signin') }, payload: { role: 'nurse' } });
      expect([r.statusCode, r.json().error.code]).toEqual([503, 'DEMO_NOT_SEEDED']);
    } finally {
      await app.close();
    }
  });

  it('approves new tablets on enrolment in demo mode only', async () => {
    for (const demo of [true, false]) {
      await reset(owner);
      const app = buildApp(app_.db, { origin: ORIGIN, demo, ward: 'Demo Ward' });
      try {
        const deviceId = crypto.randomUUID();
        const r = await app.inject({ method: 'POST', url: '/api/v1/devices', headers: CSRF, payload: { deviceId, publicKey: 'A'.repeat(43), label: 'Typed by a visitor' } });
        expect(r.statusCode).toBe(202);
        const { rows } = await owner.query('SELECT status, label FROM devices WHERE device_id = $1', [deviceId]);
        // Other visitors see labels, so the demo does not keep what was sent.
        expect(rows).toEqual([demo ? { status: 'active', label: 'Demo tablet' } : { status: 'pending', label: 'Typed by a visitor' }]);
        const audits = await owner.query("SELECT device_id, outcome, code FROM audit_log WHERE action = 'DEVICE_APPROVE'");
        expect(audits.rows).toEqual(demo ? [{ device_id: deviceId, outcome: 'ok', code: 'demo' }] : []);
      } finally {
        await app.close();
      }
    }
  });

  it('finishes an enrolment that was cut off before its approval, for the same key only', async () => {
    for (const demo of [true, false]) {
      const app = buildApp(app_.db, { origin: ORIGIN, demo, ward: 'Demo Ward' });
      try {
        const d = await addDevice(app_.pool, 'pending');
        const enrol = async (publicKey: string) => {
          const r = await app.inject({ method: 'POST', url: '/api/v1/devices', headers: CSRF, payload: { deviceId: d.deviceId, publicKey, label: 'Demo tablet' } });
          const { rows } = await owner.query('SELECT status FROM devices WHERE device_id = $1', [d.deviceId]);
          return [r.statusCode, rows[0].status];
        };
        const key = d.publicKeyRaw?.toString('base64url') ?? '';
        expect(await enrol('A'.repeat(43))).toEqual([409, 'pending']);
        expect(await enrol(key)).toEqual(demo ? [202, 'active'] : [409, 'pending']);
        expect(await enrol(key)).toEqual([409, demo ? 'active' : 'pending']);
      } finally {
        await app.close();
      }
    }
  });

  it('shares one limit of 60 an hour per client between enrolment and demo sign-in (SEC-23)', async () => {
    const app = buildApp(app_.db, { origin: ORIGIN, demo: true, ward: 'Demo Ward' });
    try {
      const post = (url: string) => app.inject({ method: 'POST', url, headers: CSRF, payload: {} });
      for (let i = 0; i < 30; i++) {
        expect((await post('/api/v1/devices')).statusCode).toBe(422);
        expect((await post('/api/v1/demo/signin')).statusCode).toBe(422);
      }
      for (const url of ['/api/v1/devices', '/api/v1/demo/signin']) {
        const r = await post(url);
        expect([url, r.statusCode, r.json().error.code]).toEqual([url, 429, 'RATE_LIMITED']);
      }
    } finally {
      await app.close();
    }
  });
});

describe('branding flag (FR-17)', () => {
  it('tells tablets this server is the demo', async () => {
    const app = buildApp(app_.db, { origin: ORIGIN, demo: true, ward: 'Demo Ward' });
    try {
      expect((await app.inject({ method: 'GET', url: '/api/v1/branding' })).json().demo).toBe(true);
    } finally {
      await app.close();
    }
  });
});

describe('alerts (SEC-20, FR-17)', () => {
  it('leaves out CLOCK_SKEW, DEVICE_LAGGING and BACKUP_STALE in demo mode only', async () => {
    const d = await addDevice(app_.pool);
    await addStaff(app_.pool, 'S-0001', 'admin');
    const cookie = await sessionCookie(app_.pool, 'S-0001', d.deviceId);
    const quiet = await addDevice(app_.pool);
    await owner.query("UPDATE devices SET last_seen_at = now() - interval '61 minutes', last_clock_offset_ms = 300000 WHERE device_id = $1", [quiet.deviceId]);
    await owner.query("INSERT INTO audit_log (action, outcome, request_id, server_time) VALUES ('BACKUP_DONE', 'ok', 'r', now() - interval '2 hours')");
    for (const demo of [true, false]) {
      const app = buildApp(app_.db, { origin: ORIGIN, demo, ward: 'Demo Ward' });
      try {
        const alerts = (await app.inject({ method: 'GET', url: '/api/v1/alerts', headers: { cookie } })).json().alerts as { code: string }[];
        expect(alerts.map((a) => a.code)).toEqual(demo ? [] : ['CLOCK_SKEW', 'DEVICE_LAGGING', 'BACKUP_STALE']);
      } finally {
        await app.close();
      }
    }
  });
});

describe('events the demo refuses (SEC-33)', () => {
  /** Pushes to a demo or a ward server as an admin; returns each event's status or refusal code. */
  const pushTo = async (demo: boolean, cookie: string, deviceId: string, events: object[]) => {
    const app = buildApp(app_.db, { origin: ORIGIN, demo, ward: 'Demo Ward' });
    try {
      const r = await app.inject({ method: 'POST', url: '/api/v1/events', headers: { ...CSRF, cookie }, payload: { deviceId, events } });
      expect(r.statusCode).toBe(200);
      return (r.json().results as { status: string; code?: string }[]).map((x) => x.code ?? x.status);
    } finally {
      await app.close();
    }
  };
  const tablet = async () => {
    await reset(owner);
    const d = await addDevice(app_.pool);
    await addStaff(app_.pool, 'S-0001', 'admin');
    return { d, cookie: await sessionCookie(app_.pool, 'S-0001', d.deviceId) };
  };

  it('ward settings are refused one by one, so the rest of the queue goes through', async () => {
    for (const demo of [true, false]) {
      const { d, cookie } = await tablet();
      const events = [admitOn(d, 1), signed(d, 'WARD_CONFIGURED', { beds: [{ bedId: 'B01', label: 'Bed 1' }] }), admitOn(d, 2)];
      expect(await pushTo(demo, cookie, d.deviceId, events)).toEqual(['appended', demo ? 'DEMO_BLOCKED' : 'appended', 'appended']);
    }
  });

  it('new events are refused from 20,000 log entries on; a retry of an old one still says duplicate', async () => {
    for (const demo of [true, false]) {
      const { d, cookie } = await tablet();
      const old = admitOn(d, 1);
      await pushTo(demo, cookie, d.deviceId, [old]);
      await owner.query('UPDATE log_head SET last_seq = 19999');
      expect(await pushTo(demo, cookie, d.deviceId, [admitOn(d, 2), admitOn(d, 3), old])).toEqual(['appended', demo ? 'DEMO_FULL' : 'appended', 'duplicate']);
    }
  });
});
