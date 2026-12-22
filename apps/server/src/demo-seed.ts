// Nightly reset of the recruiter demo (FR-17, SEC-33): wipes the database and loads a small synthetic ward.
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { formatHlc, nextHlc, signingInput, type AnyEvent, type Hlc } from '@wdb/shared';
import { approveDevice } from './admin.ts';
import { appendBatch } from './append.ts';
import { fingerprint, hashPin, newToken, tokenHash } from './auth.ts';
import { GENESIS_HASH } from './chain.ts';
import { devices, logHead, sessions, staff, wardSettings } from './db/schema.ts';
import type { Db } from './db.ts';
import { assertDemoWard, DEMO_ACCENT, DEMO_BAYS, DEMO_HOSPITAL, DEMO_STAFF } from './demo.ts';
import { runMigrations } from './migrate.ts';

// Made up by faker: `pnpm seed --patients 6 --seed 7` (SEC-17).
const DEMO_PATIENTS = [
  { label: 'Gustavo Johns', bedId: 'B01' },
  { label: 'Maxine Wilkinson', bedId: 'B02' },
  { label: 'Elliot Wintheiser', bedId: 'B04' },
  { label: 'Isidro Hagenes', bedId: 'B07' },
  { label: 'Julianne Hane', bedId: 'B08' },
  { label: 'Ila Schinner', bedId: 'B10' },
];

/** A plain 64 × 64 square in the demo accent colour: no text, nothing like a real hospital's logo. */
function plainLogoPng(): Buffer {
  const side = 64;
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header.set([8, 2], 8); // 8 bits per channel, RGB
  const pixel = Buffer.from(DEMO_ACCENT.slice(1), 'hex');
  const row = Buffer.concat([Buffer.alloc(1), Buffer.alloc(side * 3, pixel)]); // each row starts with filter type 0
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc(row.length * side, row))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Empties every table and loads the demo ward, together or not at all: a failed reset leaves yesterday's data.
 * `owner` and `ownerDb` are the same owner-role connection pool.
 */
export async function resetDemo(owner: pg.Pool, ownerDb: Db, ward: string): Promise<void> {
  assertDemoWard(ward); // first: never wipe a ward server
  await assertDemoDatabase(owner);
  await runMigrations(drizzle(owner));
  // A push locks these tables in another order, so the two can deadlock and Postgres may abort this side. Reordering the
  // TRUNCATE would only move the deadlock to session checks.
  for (let attempt = 1; ; attempt++) {
    try {
      return await ownerDb.transaction(seed);
    } catch (e) {
      const { code, cause } = e as { code?: string; cause?: { code?: string } };
      if (attempt === 3 || (code ?? cause?.code) !== '40P01') throw e;
    }
  }
}

/** SEC-33: the ward name is only a setting. Refuse a database in use that this function did not load itself. */
async function assertDemoDatabase(owner: pg.Pool): Promise<void> {
  // Before the first migration there are no tables, and an old schema has no ward_settings.
  const any = async (table: string, query: string, values: string[] = []) => {
    const { rows } = await owner.query('SELECT to_regclass($1) IS NOT NULL AS found', [table]);
    return rows[0].found && (await owner.query(query, values)).rows.length > 0;
  };
  if (await any('ward_settings', 'SELECT 1 FROM ward_settings WHERE hospital_name = $1 LIMIT 1', [DEMO_HOSPITAL])) return;
  if ((await any('staff', 'SELECT 1 FROM staff LIMIT 1')) || (await any('events', 'SELECT 1 FROM events LIMIT 1')))
    throw new Error('This database is in use and is not the demo: reset refused (SEC-33)');
}

async function seed(db: Db): Promise<void> {
  await db.execute(sql`TRUNCATE events, audit_log, sessions, devices, staff, ward_settings RESTART IDENTITY CASCADE`);
  await db.update(logHead).set({ lastSeq: 0, lastHash: GENESIS_HASH });

  // Nobody knows these PINs: the demo staff only sign in with one tap.
  const { hash: pinHash, salt: pinSalt } = await hashPin(randomBytes(16).toString('hex'));
  await db.insert(staff).values([
    { staffId: DEMO_STAFF.admin, role: 'admin', displayName: 'Demo admin', pinHash, pinSalt, status: 'active' },
    { staffId: DEMO_STAFF.charge, role: 'charge', displayName: 'Demo charge nurse', pinHash, pinSalt, status: 'active' },
    { staffId: DEMO_STAFF.nurse, role: 'nurse', displayName: 'Demo nurse', pinHash, pinSalt, status: 'active' },
  ]);
  await db
    .insert(wardSettings)
    .values({ id: 1, hospitalName: DEMO_HOSPITAL, accent: DEMO_ACCENT, logo: plainLogoPng(), logoType: 'image/png', bays: DEMO_BAYS, updatedBy: DEMO_STAFF.admin });

  // The log only takes events signed by an approved tablet its staff member has signed in on (SEC-18), so the seed
  // enrols one. Its private key and session token are never stored.
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x ?? '', 'base64url');
  const deviceId = randomUUID();
  await db.insert(devices).values({ deviceId, publicKey: raw, fingerprint: fingerprint(raw), label: 'Demo seed' });
  const tempPrefix = await approveDevice(db, deviceId);
  await db.insert(sessions).values({ tokenHash: tokenHash(newToken()), staffId: DEMO_STAFF.admin, deviceId, expiresAt: new Date() });

  let hlc: Hlc | null = null;
  const bodies: Pick<AnyEvent, 'type' | 'payload'>[] = [
    { type: 'WARD_CONFIGURED', payload: { beds: DEMO_BAYS.flatMap((b) => b.beds).map((bedId, i) => ({ bedId, label: `Bed ${i + 1}` })) } },
    ...DEMO_PATIENTS.map((p, i) => ({ type: 'ADMIT' as const, payload: { patientId: `T-${tempPrefix}-${String(i + 1).padStart(4, '0')}`, ...p } })),
  ];
  const events = bodies.map((b, i) => {
    hlc = nextHlc(hlc, Date.now());
    const e = {
      v: 1,
      eventId: randomUUID(),
      ...b,
      deviceId,
      deviceSeq: i + 1,
      staffId: DEMO_STAFF.admin,
      basedOn: 0,
      hlc: formatHlc(hlc, tempPrefix),
      clientTime: new Date().toISOString(),
      sig: '',
    } as AnyEvent;
    return { ...e, sig: sign(null, Buffer.from(signingInput(e)), privateKey).toString('base64url') };
  });
  const out = await appendBatch(db, deviceId, events, { requestId: 'demo-seed' });
  if (!out.ok || out.results.some((r) => r.status !== 'appended')) throw new Error(`Demo seed refused: ${JSON.stringify(out)}`);
}
