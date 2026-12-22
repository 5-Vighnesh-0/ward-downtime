// FR-17 hosted demo on the tablet: one-tap sign-in, the Go offline switch and planned stream closes.
import { getEventListeners } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Dexie } from 'dexie';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { copy } from '../src/copy.en.ts';
import { SignInScreen } from '../src/screens/Access.tsx';
import { openDb, type WdbDb } from '../src/sync/db.ts';
import { demoSignIn, enroll, enrollDemo, findDemo, forgetDemoTablet, offlineSwitch, type Net } from '../src/sync/device.ts';
import { SyncEngine } from '../src/sync/engine.ts';
import { loadBranding, NO_BRANDING } from '../src/ui/branding.ts';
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
  vi.restoreAllMocks();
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

  it('ends open requests where AbortSignal.any loses its signal (WebKit garbage-collects it)', async () => {
    vi.spyOn(AbortSignal, 'any').mockImplementation(() => new AbortController().signal);
    const { net, calls } = fakeNet({ 'GET /x': () => json(200, {}) });
    const sw = offlineSwitch(net);
    const own = new AbortController();
    await sw.net.fetch('http://demo.test/x', { signal: own.signal });
    sw.set(true);
    expect(calls[0]?.signal?.reason).toEqual(new TypeError('offline (demo switch)'));
    expect(getEventListeners(own.signal, 'abort')).toHaveLength(0); // nothing left behind on a long-lived signal
  });

  it('passes on a caller’s signal that has already aborted, with its reason', async () => {
    const { net, calls } = fakeNet({ 'GET /x': () => json(200, {}) });
    await offlineSwitch(net).net.fetch('http://demo.test/x', { signal: AbortSignal.abort('gone') });
    expect(calls[0]?.signal?.reason).toBe('gone');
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

  it('ends each stream’s own signal when that stream is over, so nothing piles up on a tablet that runs for months', async () => {
    let streams = 0;
    const { net, calls } = fakeNet({ ...DEVICES, ...SIGNIN, ...EVENTS, 'GET /api/v1/stream': (c) => stream(c, ++streams <= 3 ? 'event: reconnect\ndata: {}\n\n' : ': ping\n\n', streams <= 3) });
    const e = await signedIn(net);
    void e.connect();
    await eventually(() => streams === 4, 500);
    const signals = () => calls.filter((c) => c.path === '/api/v1/stream').map((c) => c.signal?.aborted);
    expect(signals()).toEqual([true, true, true, false]);
    e.stop();
    expect(signals()).toEqual([true, true, true, true]);
  });
});

describe('automatic enrolment (no code to read out, no admin)', () => {
  const branding = { ...NO_BRANDING, ward: 'Demo Ward', demo: true };
  const active = () => json(200, { status: 'active', tempPrefix: 'K7' });

  /** `status`: the server's reply to the status check; `enrolment`: its reply to an enrolment. */
  function server(status: () => Response, enrolment = DEVICES['POST /api/v1/devices']) {
    const enrolments: unknown[] = [];
    const net: Net = {
      baseUrl: 'http://demo.test',
      now: () => Date.now(),
      fetch: async (_, init) => (init?.method === 'POST' ? (enrolments.push(JSON.parse(String(init.body))), enrolment()) : status()),
    };
    return { net, enrolments };
  }
  const freshDb = () => (db = openDb(`wdb-demo-${++dbs}`));

  it('enrolls as "Demo tablet", is ready at once and remembers that this is the demo', async () => {
    const { net, enrolments } = server(active);
    await enrollDemo(freshDb(), net, branding);
    expect(enrolments).toMatchObject([{ label: 'Demo tablet' }]);
    expect((await db.meta.get('device'))?.tempPrefix).toBe('K7');
    expect((await loadBranding(db)).demo).toBe(true); // a reload before the first sign-in still knows
  });

  it('only checks the status when the tablet has already enrolled', async () => {
    const { net, enrolments } = server(active);
    await enroll(freshDb(), net, 'Demo tablet');
    await enrollDemo(db, net, branding);
    expect(enrolments).toHaveLength(1);
  });

  it('goes on when the server has the tablet but its reply was lost (DEVICE_EXISTS)', async () => {
    const { net } = server(active, () => refused(409, 'DEVICE_EXISTS'));
    await enrollDemo(freshDb(), net, branding);
    expect((await db.meta.get('device'))?.tempPrefix).toBe('K7');
  });

  it('fails when the server does not approve it, so the screen can offer a retry', async () => {
    const { net } = server(() => json(200, { status: 'pending', tempPrefix: null }));
    await expect(enrollDemo(freshDb(), net, branding)).rejects.toThrow(/DEVICE_NOT_ACTIVE/);
  });

  it('after the nightly reset, forgets a tablet from an earlier visit that the server no longer knows', async () => {
    const { net } = server(() => refused(401, 'DEVICE_SIG_INVALID'));
    await enroll(freshDb(), net, 'Demo tablet');
    const err = await enrollDemo(db, net, branding).catch((e: unknown) => e);
    expect(await forgetDemoTablet(db, err)).toBe(true);
    expect(await Dexie.exists(db.name)).toBe(false);
  });

  it('never forgets a tablet enrolled during this page load, so it cannot loop', async () => {
    const { net } = server(() => refused(401, 'DEVICE_SIG_INVALID'));
    const err = await enrollDemo(freshDb(), net, branding).catch((e: unknown) => e);
    expect(await forgetDemoTablet(db, err)).toBe(false);
    expect(await forgetDemoTablet(db, await enrollDemo(db, net, branding).catch((e: unknown) => e))).toBe(false); // nor on retry
    expect(await db.meta.get('device')).toBeDefined();
  });

  it('keeps the tablet on any other error', async () => {
    const { net } = server(active);
    await enroll(freshDb(), net, 'Demo tablet');
    expect(await forgetDemoTablet(db, new TypeError('Failed to fetch'))).toBe(false);
    expect(await db.meta.get('device')).toBeDefined();
  });
});

describe('is this the demo? (first start)', () => {
  const ward = NO_BRANDING;
  const demo = { ...NO_BRANDING, demo: true };

  it('says so at once when the first answer is the demo, without showing the ward set-up', async () => {
    const onWard = vi.fn();
    expect(await findDemo(async () => demo, onWard, () => false, 20)).toBe(demo);
    await new Promise((r) => setTimeout(r, 40));
    expect(onWard).not.toHaveBeenCalled();
  });

  it('shows the ward set-up when the server is slow, and still switches when the answer comes', async () => {
    const onWard = vi.fn();
    const late = findDemo(() => new Promise((r) => setTimeout(() => r(demo), 80)), onWard, () => false, 20);
    await new Promise((r) => setTimeout(r, 40));
    expect(onWard).toHaveBeenCalled();
    expect(await late).toBe(demo);
  });

  it('keeps asking after a failed first request', async () => {
    const answers = [ward, ward, demo];
    expect(await findDemo(async () => answers.shift() ?? ward, () => undefined, () => false, 5)).toBe(demo);
  });

  it('stops asking once a ward tablet is approved', async () => {
    const ask = vi.fn(async () => ward);
    expect(await findDemo(ask, () => undefined, () => ask.mock.calls.length >= 3, 5)).toBeNull();
    expect(ask).toHaveBeenCalledTimes(3);
  });
});

describe('sign-in screen', () => {
  const html = (demo?: boolean) => renderToStaticMarkup(createElement(SignInScreen, { db: openDb(`wdb-demo-${++dbs}`), net: fakeNet({}).net, demo, onSignedIn: () => undefined }));

  it('offers the three demo roles in demo mode only', () => {
    for (const label of ['Try as nurse', 'Try as charge nurse', 'Try as admin']) {
      expect(html(true)).toContain(label);
      expect(html()).not.toContain(label);
    }
  });
});

describe('changes the demo server refuses (SEC-33)', () => {
  it('are explained in plain words in My changes; other codes still say to tell IT', () => {
    expect(copy.failed('DEMO_FULL')).toBe('Failed: The demo is full until tonight’s reset.');
    expect(copy.failed('DEMO_BLOCKED')).toBe('Failed: Not available in the demo.');
    expect(copy.failed('ROLE_FORBIDDEN')).toContain('code ROLE_FORBIDDEN');
  });
});
