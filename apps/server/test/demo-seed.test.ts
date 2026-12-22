// FR-17, SEC-33: demo seed, nightly reset and scheduled jobs.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  expect(out).toMatchObject({ ok: true, results: [{ status: 'appended' }] });
}

const counts = () =>
  owner.query(`SELECT (SELECT count(*) FROM events) AS events, (SELECT count(*) FROM audit_log) AS audit, (SELECT count(*) FROM sessions) AS sessions,
    (SELECT count(*) FROM devices) AS devices, (SELECT count(*) FROM staff) AS staff, (SELECT last_seq FROM log_head) AS head`).then((r) => r.rows[0]);

/** Resolves once some connection waits for a lock on `table`. */
const waiting = (table: string) =>
  vi.waitFor(async () => {
    const { rows } = await owner.query('SELECT 1 FROM pg_locks WHERE NOT granted AND relation = $1::regclass', [table]);
    expect(rows.length).toBeGreaterThan(0);
  }, 3000);

describe('resetDemo', () => {
  it('replaces everything with the demo ward', async () => {
    await resetDemo(owner, ownerDb, 'Demo Ward');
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
    const before = await counts();
    await expect(resetDemo(owner, ownerDb, 'Ward 7')).rejects.toThrow(/Demo/);
    expect(await counts()).toEqual(before);
    expect(before).toMatchObject({ events: '1', staff: '1', head: '1' });
  });

  it('refuses a database in use that is not the demo, whatever the ward name says (SEC-33)', async () => {
    await leaveData();
    const before = await counts();
    await expect(resetDemo(owner, ownerDb, 'Demo Ward')).rejects.toThrow(/not the demo/);
    await owner.query("INSERT INTO ward_settings (id, hospital_name) VALUES (1, 'Another Hospital')");
    await expect(resetDemo(owner, ownerDb, 'Demo Ward')).rejects.toThrow(/not the demo/);
    expect(await counts()).toEqual(before);
  });

  it('loads into a database with no tables yet', async () => {
    const name = 'wdb_demo_empty';
    await owner.query(`DROP DATABASE IF EXISTS ${name}`);
    await owner.query(`CREATE DATABASE ${name}`);
    const empty = createDb(OWNER_URL.replace(/wdb_test$/, name));
    try {
      await resetDemo(empty.pool, empty.db, 'Demo Ward');
      expect(await verifyChain(empty.db)).toMatchObject({ ok: true, headSeq: 7 });
    } finally {
      await empty.pool.end();
      await owner.query(`DROP DATABASE ${name}`);
    }
  });

  it('tries again when a push at the same moment deadlocks with it', async () => {
    await resetDemo(owner, ownerDb, 'Demo Ward');
    const push = await app_.pool.connect(); // locks devices first, then events, like appendBatch
    try {
      await push.query('BEGIN');
      await push.query('SELECT 1 FROM devices FOR UPDATE');
      const done = resetDemo(owner, ownerDb, 'Demo Ward').then(() => 'reset', (e: unknown) => e);
      await waiting('devices'); // the reset holds events and waited first, so Postgres picks it as the one to abort
      await push.query('SELECT 1 FROM events LIMIT 1');
      await push.query('COMMIT');
      expect(await done).toBe('reset');
    } finally {
      push.release();
    }
    expect(await verifyChain(ownerDb)).toMatchObject({ ok: true, headSeq: 7 });
  });

  it('gives up after 3 deadlocks, and at once on any other error', async () => {
    const tx = vi.spyOn(ownerDb, 'transaction');
    try {
      tx.mockRejectedValue(Object.assign(new Error('failed query'), { cause: { code: '40P01' } }));
      await expect(resetDemo(owner, ownerDb, 'Demo Ward')).rejects.toThrow('failed query');
      expect(tx).toHaveBeenCalledTimes(3);
      tx.mockClear();
      tx.mockRejectedValue(new Error('other'));
      await expect(resetDemo(owner, ownerDb, 'Demo Ward')).rejects.toThrow('other');
      expect(tx).toHaveBeenCalledTimes(1);
    } finally {
      tx.mockRestore();
    }
  });

  it('is not tampering to a chain check that starts while it runs (SEC-10)', async () => {
    await resetDemo(owner, ownerDb, 'Demo Ward');
    const c = await owner.connect();
    try {
      await c.query('BEGIN');
      await c.query("TRUNCATE events; UPDATE log_head SET last_seq = 0, last_hash = decode(repeat('00', 32), 'hex')");
      const check = verifyChain(app_.db);
      await waiting('events');
      await c.query('COMMIT');
      expect(await check).toMatchObject({ ok: true, headSeq: 0 });
    } finally {
      c.release();
    }
  });

  it('keeps the old data when the new data cannot be loaded', async () => {
    await resetDemo(owner, ownerDb, 'Demo Ward');
    await leaveData();
    const before = await counts();
    await owner.query('ALTER TABLE ward_settings ADD CONSTRAINT test_refuse CHECK (false) NOT VALID');
    try {
      await expect(resetDemo(owner, ownerDb, 'Demo Ward')).rejects.toThrow();
    } finally {
      await owner.query('ALTER TABLE ward_settings DROP CONSTRAINT test_refuse');
    }
    expect(await counts()).toEqual(before);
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
        // Wrong, a prefix, extra characters, and the secret without its scheme: only the exact value passes.
        for (const authorization of [undefined, '', 'Bearer wrong', 'Bearer test-secreT', 'Bearer ', 'Bearer test-secre', 'Bearer test-secret1', 'Bearer test-secret ', 'Bearer  test-secret', 'test-secret']) {
          const r = await app.inject({ method: 'GET', url, headers: authorization === undefined ? {} : { authorization } });
          expect([url, authorization, r.statusCode, r.json().error.code]).toEqual([url, authorization, 401, 'CRON_UNAUTHORIZED']);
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

  it('a reset ends the open streams, which still follow the old log', async () => {
    await resetDemo(owner, ownerDb, 'Demo Ward');
    const d = await addDevice(app_.pool);
    const cookie = await sessionCookie(app_.pool, 'S-0903', d.deviceId);
    const app = buildApp(app_.db, { ...opts, demo: true, onDemoReset: () => resetDemo(owner, ownerDb, 'Demo Ward') });
    try {
      const base = await app.listen({ host: '127.0.0.1', port: 0 });
      const stream = await fetch(`${base}/api/v1/stream`, { headers: { cookie }, signal: AbortSignal.timeout(3000) });
      expect((await app.inject({ method: 'GET', url: JOBS[0] ?? '', headers: { authorization: 'Bearer test-secret' } })).statusCode).toBe(200);
      await stream.text(); // resolves only once the server ends the stream
    } finally {
      await app.close();
    }
  });

  it('a broken chain shows on every server copy until the next reset', async () => {
    await resetDemo(owner, ownerDb, 'Demo Ward');
    const make = () => buildApp(app_.db, { ...opts, demo: true, onDemoReset: () => resetDemo(owner, ownerDb, 'Demo Ward') });
    const [a, b] = [make(), make()];
    const codes = async (app: typeof a) => {
      const d = await addDevice(app_.pool);
      const cookie = await sessionCookie(app_.pool, 'S-0901', d.deviceId);
      return (await app.inject({ method: 'GET', url: '/api/v1/alerts', headers: { cookie } })).json().alerts;
    };
    try {
      await owner.query('UPDATE log_head SET last_seq = 5');
      expect(await a.checkChain()).toMatchObject({ ok: false });
      for (const app of [a, b]) expect(await codes(app)).toEqual([{ code: 'CHAIN_BREAK', detail: 'log entry 8 does not verify' }]);
      expect((await b.inject({ method: 'GET', url: JOBS[0] ?? '', headers: { authorization: 'Bearer test-secret' } })).statusCode).toBe(200);
      for (const app of [a, b]) expect(await codes(app)).toEqual([]);
    } finally {
      await a.close();
      await b.close();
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

describe('Vercel entry (FR-17)', () => {
  const ENTRY_ENV = {
    DATABASE_URL: `${OWNER_URL}?application_name=vercel-entry`, // Neon gives the owner role here
    DATABASE_URL_UNPOOLED: OWNER_URL,
    WDB_APP_PASSWORD: 'p@ss/%41:word',
    WDB_DEMO: '1',
    VERCEL_ENV: 'production',
    WDB_WARD_NAME: 'Demo Ward',
    WDB_ORIGIN: ORIGIN,
    CRON_SECRET: 'test-secret',
    LOG_LEVEL: 'silent',
  };

  it('serves requests as wdb_app, never as the owner, and runs the reset', async () => {
    for (const [k, v] of Object.entries(ENTRY_ENV)) vi.stubEnv(k, v);
    const { default: handler, appRoleUrl } = await import('../src/vercel.ts');
    const server = createServer((req, res) => void handler(req, res));
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const branding = await fetch(`${base}/api/v1/branding`);
      expect(branding.status).toBe(200);
      expect(await branding.json()).toMatchObject({ demo: true, ward: 'Demo Ward' });
      const { rows } = await owner.query("SELECT DISTINCT usename FROM pg_stat_activity WHERE application_name = 'vercel-entry'");
      expect(rows).toEqual([{ usename: 'wdb_app' }]);

      const done = await fetch(`${base}/api/v1/cron/reset`, { headers: { authorization: 'Bearer test-secret' } });
      expect(done.status).toBe(200);
      expect(await (await fetch(`${base}/api/v1/branding`)).json()).toMatchObject({ hospitalName: 'Demo General Hospital' });

      // The test database trusts everyone, so check here that the password survives the URL.
      const url = new URL(appRoleUrl('postgres://own:old@db.invalid/x?sslmode=require', ENTRY_ENV.WDB_APP_PASSWORD));
      expect([url.username, decodeURIComponent(url.password), url.host, url.search]).toEqual(['wdb_app', ENTRY_ENV.WDB_APP_PASSWORD, 'db.invalid', '?sslmode=require']);
    } finally {
      vi.unstubAllEnvs();
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  });

  it('survives a database connection lost in the middle of a request', async () => {
    for (const [k, v] of Object.entries(ENTRY_ENV)) vi.stubEnv(k, v);
    const { default: handler } = await import('../src/vercel.ts');
    const server = createServer((req, res) => void handler(req, res));
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const block = await owner.connect();
    try {
      await fetch(`${base}/api/v1/branding`);
      await block.query('BEGIN; LOCK TABLE events');
      const check = fetch(`${base}/api/v1/cron/verify-chain`, { headers: { authorization: 'Bearer test-secret' } });
      await waiting('events');
      await owner.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'vercel-entry'");
      expect((await check).status).toBe(500); // vitest fails the run if the lost connection also raises an unhandled error
      await block.query('ROLLBACK');
      expect((await fetch(`${base}/api/v1/branding`)).status).toBe(200);
    } finally {
      await block.query('ROLLBACK');
      block.release();
      vi.unstubAllEnvs();
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  });

  it('starts only as the demo', async () => {
    for (const [k, v] of Object.entries({ ...ENTRY_ENV, WDB_DEMO: 'true' })) vi.stubEnv(k, v);
    vi.resetModules();
    try {
      await expect(import('../src/vercel.ts')).rejects.toThrow('WDB_DEMO must be 1');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('has no scheduled jobs on a preview, which shares the production database', async () => {
    for (const [k, v] of Object.entries({ ...ENTRY_ENV, VERCEL_ENV: 'preview' })) vi.stubEnv(k, v);
    vi.resetModules();
    const { default: handler } = await import('../src/vercel.ts');
    const server = createServer((req, res) => void handler(req, res));
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    try {
      for (const job of ['reset', 'verify-chain']) {
        const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/cron/${job}`, { headers: { authorization: 'Bearer test-secret' } });
        expect([job, r.status]).toEqual([job, 404]);
      }
    } finally {
      vi.unstubAllEnvs();
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  });

  it('only a production build migrates the database, which previews share', () => {
    const script = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).scripts['vercel-build'] as string;
    const bin = mkdtempSync(join(tmpdir(), 'wdb-build-'));
    try {
      writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\necho "$* url=$DATABASE_URL"\n[ "$FAIL" != "${3:-}" ]\n'); // stands in for pnpm: prints the steps, fails step $FAIL
      chmodSync(join(bin, 'pnpm'), 0o755);
      const build = (env: Record<string, string>) =>
        execFileSync('/bin/sh', ['-c', script], { encoding: 'utf8', env: { PATH: bin, FAIL: 'none', DATABASE_URL_UNPOOLED: 'direct', ...env } }).trim().split('\n');
      const steps = ['--filter @wdb/web build url=', '--filter @wdb/server build:vercel url='];
      expect(build({ VERCEL_ENV: 'production' })).toEqual([...steps, '--filter @wdb/server migrate url=direct']);
      expect(() => build({ VERCEL_ENV: 'production', FAIL: 'migrate' })).toThrow();
      const skipped = [...steps, 'Not a production build: migrations and the wdb_app password skipped'];
      expect(build({ VERCEL_ENV: 'preview' })).toEqual(skipped);
      expect(build({})).toEqual(skipped);
    } finally {
      rmSync(bin, { recursive: true });
    }
  });

  it('the build sets the wdb_app password from WDB_APP_PASSWORD', async () => {
    const cwd = fileURLToPath(new URL('..', import.meta.url));
    const hash = () => owner.query("SELECT rolpassword FROM pg_authid WHERE rolname = 'wdb_app'").then((r) => r.rows[0].rolpassword as string | null);
    const before = await hash();
    try {
      const out = execFileSync(process.execPath, ['src/migrate.ts'], { cwd, encoding: 'utf8', env: { ...process.env, DATABASE_URL: OWNER_URL, WDB_APP_PASSWORD: ENTRY_ENV.WDB_APP_PASSWORD } });
      expect(await hash()).toMatch(/^SCRAM-SHA-256/);
      expect(await hash()).not.toBe(before);
      expect(out).not.toContain(ENTRY_ENV.WDB_APP_PASSWORD);
    } finally {
      await owner.query('ALTER ROLE wdb_app PASSWORD NULL'); // tests log in by trust
    }
  });
});
