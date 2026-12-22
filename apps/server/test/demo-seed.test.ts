// FR-17, SEC-33: demo seed, nightly reset and scheduled jobs.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { scanText } from '../../../tools/src/synthetic-check.ts';
import { buildApp } from '../src/app.ts';
import { logoProblem } from '../src/branding.ts';
import { createDb } from '../src/db.ts';
import { DEMO_BAYS } from '../src/demo.ts';
import { resetDemo } from '../src/demo-seed.ts';
import { readEntries } from '../src/entries.ts';
import { verifyChain } from '../src/verify-chain.ts';
import { addDevice, addStaff, admitOn, APP_URL, ORIGIN, OWNER_URL, reset, sessionCookie } from './support.ts';
import { appendBatch } from '../src/append.ts';

const { db: ownerDb, pool: owner } = createDb(OWNER_URL);
const app_ = createDb(APP_URL);
afterAll(async () => {
  await app_.pool.end();
  await owner.end();
});
beforeEach(() => reset(owner));

/** A visitor's leftovers: an extra staff member, a tablet, a session and one event in the log. */
async function leaveData(): Promise<void> {
  await addStaff(app_.pool, 'S-0001', 'admin');
  const d = await addDevice(app_.pool);
  await sessionCookie(app_.pool, 'S-0001', d.deviceId);
  const out = await appendBatch(app_.db, d.deviceId, [admitOn(d, 1)]);
  expect(out).toMatchObject({ ok: true, headSeq: 1 });
}

describe('resetDemo', () => {
  it('replaces everything with the demo ward', async () => {
    await leaveData();
    await resetDemo(owner, ownerDb, 'Demo Ward');

    const staff = await owner.query('SELECT staff_id, role, status FROM staff ORDER BY staff_id');
    expect(staff.rows).toEqual([
      { staff_id: 'S-0901', role: 'admin', status: 'active' },
      { staff_id: 'S-0902', role: 'charge', status: 'active' },
      { staff_id: 'S-0903', role: 'nurse', status: 'active' },
    ]);
    const settings = await owner.query('SELECT hospital_name, accent, logo, logo_type, bays FROM ward_settings');
    expect(settings.rows).toHaveLength(1);
    expect(settings.rows[0]).toMatchObject({ hospital_name: 'Demo General Hospital', accent: '#0e7490', logo_type: 'image/png', bays: DEMO_BAYS });
    expect(logoProblem(settings.rows[0].logo)).toBeNull();

    const entries = await readEntries(ownerDb, 0, 100);
    expect(entries.map((e) => e.event.type)).toEqual(['WARD_CONFIGURED', ...Array<string>(6).fill('ADMIT')]);
    const [first, ...admits] = entries.map((e) => e.event);
    expect(first?.type === 'WARD_CONFIGURED' && first.payload.beds.map((b) => b.bedId)).toEqual(DEMO_BAYS.flatMap((b) => b.beds));
    const labels = admits.map((e) => (e.type === 'ADMIT' ? e.payload.label : ''));
    expect(new Set(labels).size).toBe(6);
    expect(scanText('demo-seed', labels.join('\n'))).toEqual([]);
    expect(await verifyChain(ownerDb)).toMatchObject({ ok: true, headSeq: 7 });
  });

  it('can run again the next night', async () => {
    await resetDemo(owner, ownerDb, 'Demo Ward');
    await resetDemo(owner, ownerDb, 'Demo Ward');
    expect(await verifyChain(ownerDb)).toMatchObject({ ok: true, headSeq: 7 });
  });

  it('refuses a ward that is not a demo before it changes anything (SEC-33)', async () => {
    await leaveData();
    const counts = () =>
      owner.query(`SELECT (SELECT count(*) FROM events) AS events, (SELECT count(*) FROM audit_log) AS audit, (SELECT count(*) FROM sessions) AS sessions,
        (SELECT count(*) FROM devices) AS devices, (SELECT count(*) FROM staff) AS staff, (SELECT last_seq FROM log_head) AS head`).then((r) => r.rows[0]);
    const before = await counts();
    await expect(resetDemo(owner, ownerDb, 'Ward 7')).rejects.toThrow(/Demo/);
    expect(await counts()).toEqual(before);
    expect(before).toMatchObject({ events: '1', staff: '1', head: '1' });
  });
});

describe('scheduled jobs (SEC-33)', () => {
  const JOBS = ['/api/v1/cron/reset', '/api/v1/cron/verify-chain'];
  const opts = { origin: ORIGIN, ward: 'Demo Ward', cronSecret: 'test-secret' };

  it('need the secret', async () => {
    const onDemoReset = vi.fn(async () => undefined);
    const app = buildApp(app_.db, { ...opts, demo: true, onDemoReset });
    try {
      for (const url of JOBS) {
        for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: 'Bearer test-secreT' }]) {
          const r = await app.inject({ method: 'GET', url, headers });
          expect([url, r.statusCode, r.json().error.code]).toEqual([url, 401, 'CRON_UNAUTHORIZED']);
        }
      }
      expect(onDemoReset).not.toHaveBeenCalled();
      const headers = { authorization: 'Bearer test-secret' };
      const done = await app.inject({ method: 'GET', url: '/api/v1/cron/reset', headers });
      expect([done.statusCode, done.json()]).toEqual([200, { ok: true }]);
      expect(onDemoReset).toHaveBeenCalledTimes(1);
      const chain = await app.inject({ method: 'GET', url: '/api/v1/cron/verify-chain', headers });
      expect(chain.statusCode).toBe(200);
      expect(chain.json()).toMatchObject({ ok: true });
    } finally {
      await app.close();
    }
  });

  it('are 404 outside demo mode, or with no secret set', async () => {
    for (const o of [opts, { ...opts, demo: true, cronSecret: '' }]) {
      const app = buildApp(app_.db, o);
      try {
        for (const url of JOBS) expect((await app.inject({ method: 'GET', url, headers: { authorization: 'Bearer test-secret' } })).statusCode).toBe(404);
      } finally {
        await app.close();
      }
    }
  });
});
