// FR-17 hosted demo on the tablet: one-tap sign-in, the Go offline switch and planned stream closes.
import { afterEach, describe, expect, it } from 'vitest';
import { openDb, type WdbDb } from '../src/sync/db.ts';
import { demoSignIn, enroll, offlineSwitch, type Net } from '../src/sync/device.ts';
import { SyncEngine } from '../src/sync/engine.ts';
import { eventually } from './support.ts';

interface Call {
  method: string;
  path: string;
  headers: Headers;
  body: unknown;
  signal: AbortSignal | null | undefined;
}

let dbs = 0;
let db: WdbDb;
let engine: SyncEngine | undefined;
afterEach(() => {
  engine?.stop();
  engine = undefined;
});

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const refused = (status: number, code: string) => json(status, { error: { code, message: code } });

/** A server made of one function per "METHOD /path"; anything else answers 404. Records every call. */
function fakeNet(routes: Record<string, (c: Call) => Response | Promise<Response>>): { net: Net; calls: Call[] } {
  const calls: Call[] = [];
  const fetchIt = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const call: Call = { method: init.method ?? 'GET', path: url.pathname, headers: new Headers(init.headers), body: init.body ? JSON.parse(String(init.body)) : null, signal: init.signal };
    calls.push(call);
    return (routes[`${call.method} ${call.path}`] ?? (() => refused(404, 'NOT_FOUND')))(call);
  };
  return { net: { baseUrl: 'http://demo.test', now: () => Date.now(), fetch: fetchIt }, calls };
}

/** An SSE reply that sends `text`, then stays open or closes; like real fetch, it fails when its signal aborts. */
const stream = (c: Call, text: string, close: boolean) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(ctl) {
        ctl.enqueue(new TextEncoder().encode(text));
        if (close) ctl.close();
        else c.signal?.addEventListener('abort', () => ctl.error(c.signal?.reason));
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );

const DEVICES = { 'POST /api/v1/devices': () => json(201, { status: 'active', fingerprint: 'ABCD1234EFGH' }) };
const EVENTS = { 'GET /api/v1/events': () => json(200, { headSeq: 0, headHash: '0'.repeat(64), entries: [] }) };
const SIGNIN = { 'POST /api/v1/demo/signin': () => json(201, { staffId: 'S-9002', role: 'charge', expiresAt: '2099-01-01T00:00:00.000Z', offlineUntil: '2099-01-01T00:00:00.000Z' }) };

async function signedIn(net: Net): Promise<SyncEngine> {
  db = openDb(`wdb-demo-${++dbs}`);
  await enroll(db, net, 'Demo tablet');
  await demoSignIn(db, net, 'charge');
  return (engine = await SyncEngine.open(db, net));
}

describe('demoSignIn', () => {
  it('sends the role signed by the tablet and stores who is signed in', async () => {
    const { net, calls } = fakeNet({ ...DEVICES, ...SIGNIN });
    await signedIn(net);
    const call = calls.find((c) => c.path === '/api/v1/demo/signin');
    expect(call?.body).toEqual({ role: 'charge' });
    expect(call?.headers.get('x-wdb-device-sig')).toBeTruthy();
    expect(await db.session.get('current')).toEqual({ id: 'current', staffId: 'S-9002', role: 'charge', expiresAt: '2099-01-01T00:00:00.000Z' });
  });
});

describe('offlineSwitch', () => {
  it('blocks new requests while off and lets them through again after', async () => {
    const { net, calls } = fakeNet({ 'GET /x': () => json(200, {}) });
    const sw = offlineSwitch(net);
    sw.set(true);
    await expect(sw.net.fetch('http://demo.test/x')).rejects.toThrow(new TypeError('offline (demo switch)'));
    expect(calls).toHaveLength(0);
    sw.set(false);
    expect((await sw.net.fetch('http://demo.test/x')).status).toBe(200);
    expect(calls[0]?.signal?.aborted).toBe(false);
  });

  it('still honours the caller’s own signal', async () => {
    const { net, calls } = fakeNet({ 'GET /x': () => json(200, {}) });
    const own = new AbortController();
    await offlineSwitch(net).net.fetch('http://demo.test/x', { signal: own.signal });
    own.abort();
    expect(calls[0]?.signal?.aborted).toBe(true);
  });

  it('ends a live stream that is already open, and going back online reopens it', async () => {
    let streams = 0;
    const { net } = fakeNet({ ...DEVICES, ...SIGNIN, ...EVENTS, 'GET /api/v1/stream': (c) => (streams++, stream(c, ': ping\n\n', false)) });
    const sw = offlineSwitch(net);
    const e = await signedIn(sw.net);
    void e.connect();
    await eventually(() => e.state.online);
    sw.set(true);
    await eventually(() => !e.state.online);
    expect(streams).toBe(1);
    sw.set(false);
    e.retryStream();
    await eventually(() => e.state.online && streams === 2, 500);
  });
});

describe('planned stream close (event: reconnect)', () => {
  it('reopens at once and never counts as a failure', async () => {
    let streams = 0;
    const { net } = fakeNet({ ...DEVICES, ...SIGNIN, ...EVENTS, 'GET /api/v1/stream': (c) => (++streams <= 5 ? stream(c, 'event: reconnect\ndata: {}\n\n', true) : stream(c, ': ping\n\n', false)) });
    const e = await signedIn(net);
    void e.connect();
    await eventually(() => streams === 6, 500); // three counted failures would have switched it to polling
  });
});
