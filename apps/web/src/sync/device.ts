// Device enrollment and staff sign-in against the ward server (design.md §9.2, §9.4.1).
import type { Branding, Role } from '@wdb/shared';
import { deviceSigHeader, newDeviceKey, rawPublicKey } from './crypto.ts';
import { GENESIS_HASH, type Meta, type WdbDb } from './db.ts';

export interface Net {
  baseUrl: string; // '' in the browser: same origin
  fetch: typeof fetch;
  now: () => number;
  clockOffsetMs?: number; // last X-WDB-Clock-Offset-Ms from the server (SEC-28), display only
}

export const browserNet = (): Net => ({ baseUrl: '', fetch: (input, init) => fetch(input, init), now: () => Date.now() });

/** FR-17 demo "Go offline": every request fails, and those already open (the live stream) end, until switched back. */
export function offlineSwitch(inner: Net): { net: Net; set: (offline: boolean) => void; offline: () => boolean } {
  let cut = new AbortController();
  const fetchIt: typeof fetch = async (input, init) => {
    cut.signal.throwIfAborted();
    // Not AbortSignal.any: WebKit can garbage-collect its signal, and the live stream then never ends.
    const both = new AbortController();
    for (const s of [cut.signal, init?.signal]) {
      if (s?.aborted) both.abort(s.reason);
      // `signal` drops both listeners once either fires; callers' signals always do, so none pile up on `cut`.
      s?.addEventListener('abort', () => both.abort(s.reason), { once: true, signal: both.signal });
    }
    return inner.fetch(input, { ...init, signal: both.signal });
  };
  return {
    net: { ...inner, fetch: fetchIt },
    set: (offline) => {
      if (offline) cut.abort(new TypeError('offline (demo switch)'));
      else if (cut.signal.aborted) cut = new AbortController();
    },
    offline: () => cut.signal.aborted,
  };
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterMs: number | null;
  constructor(status: number, code: string, retryAfterMs: number | null = null) {
    super(`${status} ${code}`);
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Every call carries the CSRF header and the device clock for skew measurement (§5.2, §5.8). */
export async function request(net: Net, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const res = await net.fetch(net.baseUrl + path, {
    method,
    credentials: 'same-origin',
    headers: {
      'x-wdb-request': '1',
      'x-wdb-client-time': new Date(net.now()).toISOString(),
      ...(body === undefined || body instanceof Blob ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? null : body instanceof Blob ? body : JSON.stringify(body), // a Blob carries its own type
    // A reply lost on a half-open connection would otherwise wait forever; the outbox retries safely (FR-4).
    signal: AbortSignal.timeout(30_000),
  });
  const offset = Number(res.headers.get('x-wdb-clock-offset-ms') ?? NaN);
  if (Number.isFinite(offset)) net.clockOffsetMs = offset;
  if (res.ok) return res;
  const err = (await res.json().catch(() => null)) as { error?: { code?: string } } | null;
  const retry = Number(res.headers.get('retry-after'));
  throw new ApiError(res.status, err?.error?.code ?? `HTTP_${res.status}`, Number.isFinite(retry) && retry > 0 ? retry * 1000 : null);
}

async function deviceKey(db: WdbDb): Promise<{ meta: Meta; pair: CryptoKeyPair }> {
  const [meta, key] = await Promise.all([db.meta.get('device'), db.keys.get('device')]);
  if (!meta || !key) throw new Error('device not enrolled');
  return { meta, pair: key.pair };
}

/** First launch: make the key and ID, then ask the server to enroll. Returns the fingerprint to read to the admin. */
export async function enroll(db: WdbDb, net: Net, label: string): Promise<string> {
  if (!(await db.meta.get('device'))) {
    const pair = await newDeviceKey();
    const meta: Meta = {
      deviceId: crypto.randomUUID(),
      label,
      tempPrefix: '',
      tempCounter: 0,
      lastDeviceSeq: 0,
      lastServerSeq: 0,
      headHash: GENESIS_HASH,
      hlcWallMs: 0,
      hlcCounter: 0,
      persistGranted: false,
      lastPushAt: 0,
    };
    await db.transaction('rw', db.meta, db.keys, async () => {
      await db.keys.put({ id: 'device', pair });
      await db.meta.put({ id: 'device', ...meta });
    });
  }
  const { meta, pair } = await deviceKey(db);
  const res = await request(net, 'POST', '/api/v1/devices', { deviceId: meta.deviceId, publicKey: await rawPublicKey(pair), label: meta.label });
  const { fingerprint } = (await res.json()) as { fingerprint: string };
  await db.meta.update('device', { fingerprint });
  return fingerprint;
}

/** Polls approval. On approval the server's temp-ID prefix is stored (§7.1). */
export async function enrollmentStatus(db: WdbDb, net: Net): Promise<'pending' | 'active' | 'revoked'> {
  const { meta, pair } = await deviceKey(db);
  const path = `/api/v1/devices/${meta.deviceId}/status`;
  const sig = await deviceSigHeader(meta.deviceId, pair.privateKey, 'GET', path, net.now());
  const s = (await (await request(net, 'GET', path, undefined, { 'x-wdb-device-sig': sig })).json()) as { status: 'pending' | 'active' | 'revoked'; tempPrefix: string | null };
  if (s.status === 'active' && s.tempPrefix) await db.meta.update('device', { tempPrefix: s.tempPrefix });
  return s.status;
}

/**
 * FR-17 first start: asks for the branding until the server says this is the demo, or until `done` (a ward tablet was approved).
 * `onWard` shows the ward's set-up meanwhile: after the first other answer, or after `waitMs` without one.
 */
export async function findDemo(ask: () => Promise<Branding>, onWard: () => void, done: () => boolean, waitMs = 5000): Promise<Branding | null> {
  const slow = setTimeout(onWard, waitMs);
  for (;;) {
    const branding = await ask();
    clearTimeout(slow);
    if (branding.demo) return branding;
    onWard();
    if (done()) return null;
    await new Promise((r) => setTimeout(r, waitMs));
  }
}

// Demo tablets enrolled during this page load. If the server refuses one of these, enrolling again would only loop.
const enrolledNow = new WeakSet<WdbDb>();

/** FR-17 demo: enrolls without asking anyone (the demo server approves at once). Safe to call again after a failure. */
export async function enrollDemo(db: WdbDb, net: Net, branding: Branding): Promise<void> {
  if (!(await db.meta.get('device'))?.fingerprint) {
    await enroll(db, net, 'Demo tablet').catch((e: unknown) => {
      if (!(e instanceof ApiError && e.code === 'DEVICE_EXISTS')) throw e; // enrolled, but the reply was lost
    });
    enrolledNow.add(db);
  }
  await db.meta.update('device', { branding }); // a reload before the first sign-in must still know this is the demo
  if ((await enrollmentStatus(db, net)) !== 'active') throw new ApiError(403, 'DEVICE_NOT_ACTIVE');
}

/** FR-17 demo only: the nightly reset deletes tablets on the server. Deletes this tablet's data so it can enroll again; true when it did. */
export async function forgetDemoTablet(db: WdbDb, e: unknown): Promise<boolean> {
  if (enrolledNow.has(db) || !(e instanceof ApiError && e.code === 'DEVICE_SIG_INVALID')) return false;
  await db.delete();
  return true;
}

/** Online PIN sign-in, device-signed. The session cookie is HttpOnly; only who is signed in is stored here. */
export const signIn = (db: WdbDb, net: Net, staffId: string, pin: string) => openSession(db, net, '/api/v1/sessions', { staffId, pin });

/** FR-17 demo: one tap signs in as that role's demo staff member, without a PIN. */
export const demoSignIn = (db: WdbDb, net: Net, role: 'nurse' | 'charge' | 'admin') => openSession(db, net, '/api/v1/demo/signin', { role });

async function openSession(db: WdbDb, net: Net, path: string, body: unknown): Promise<{ staffId: string; role: Role; expiresAt: string }> {
  const { meta, pair } = await deviceKey(db);
  const sig = await deviceSigHeader(meta.deviceId, pair.privateKey, 'POST', path, net.now());
  const res = await request(net, 'POST', path, body, { 'x-wdb-device-sig': sig });
  const s = (await res.json()) as { staffId: string; role: Role; expiresAt: string };
  await db.session.put({ id: 'current', staffId: s.staffId, role: s.role, expiresAt: s.expiresAt });
  return s;
}
