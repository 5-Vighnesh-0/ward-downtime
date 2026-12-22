// FR-17, NFR-Convergence: on Vercel several server copies share one database. Whatever copy a change or a reconnect
// lands on, every stream gets every entry exactly once, in server order.
import fc from 'fast-check';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { createDb } from '../src/db.ts';
import { addDevice, addStaff, admitOn, APP_URL, CSRF, ORIGIN, OWNER_URL, reset, sessionCookie } from './support.ts';

const POLL_MS = 50;
const owner = new pg.Pool({ connectionString: OWNER_URL });
const { db, pool } = createDb(APP_URL);
// streamMaxMs is short, so planned closes also happen in the middle of a run. They would hide missing polling, because a
// reconnect catches up too: stream.test.ts checks polling on its own.
const copy = () => buildApp(db, { origin: ORIGIN, streamPollMs: POLL_MS, streamMaxMs: 170 });
const copies = { a: copy(), b: copy() };
const base = { a: '', b: '' };
type Copy = keyof typeof copies;

beforeAll(async () => {
  for (const c of ['a', 'b'] as const) base[c] = await copies[c].listen({ host: '127.0.0.1', port: 0 });
});
afterAll(async () => {
  await Promise.all([copies.a.close(), copies.b.close()]);
  await pool.end();
  await owner.end();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A tablet's stream: like the real one, it reconnects by itself when the server ends the stream. */
function tablet(cookie: string, first: Copy) {
  const got: number[] = [];
  const errors: unknown[] = [];
  let ac = new AbortController();
  let running: Promise<void> = Promise.resolve();

  async function read(at: Copy, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const res = await fetch(`${base[at]}/api/v1/stream`, { headers: { cookie, 'last-event-id': String(got.at(-1) ?? 0) }, signal });
      if (res.status !== 200 || !res.body) throw new Error(`stream answered ${res.status}`);
      let buf = '';
      for await (const text of res.body.pipeThrough(new TextDecoderStream())) {
        if (signal.aborted) return;
        const blocks = (buf + text).split('\n\n');
        buf = blocks.pop() ?? '';
        for (const block of blocks) {
          const id = /^id: (\d+)\nevent: appended\n/.exec(block)?.[1];
          if (id) got.push(Number(id));
          else if (!/^(: |event: reconnect\n)/.test(block)) throw new Error(`unexpected frame: ${block}`);
        }
      }
    }
  }
  const open = (at: Copy) => {
    const { signal } = (ac = new AbortController());
    running = read(at, signal).catch((e: unknown) => void (signal.aborted || errors.push(e)));
  };
  const stop = async () => {
    ac.abort();
    await running;
  };
  open(first);
  return { got, errors, stop, reconnect: (at: Copy) => stop().then(() => open(at)) };
}

const copyArb = fc.constantFrom<Copy>('a', 'b');
const step = fc.oneof(
  { weight: 3, arbitrary: fc.record({ do: fc.constant('append' as const), via: copyArb, count: fc.integer({ min: 1, max: 3 }) }) },
  { weight: 2, arbitrary: fc.record({ do: fc.constant('reconnect' as const), who: fc.constantFrom(0, 1), to: copyArb }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('wait' as const), ms: fc.integer({ min: 1, max: 2 * POLL_MS }) }) },
);

it('every stream gets every entry exactly once, in order, across two server copies', async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 15 }), async (steps) => {
      await reset(owner);
      await addStaff(pool, 'S-0001', 'nurse');
      const signedIn = async () => {
        const d = await addDevice(pool);
        return { d, cookie: await sessionCookie(pool, 'S-0001', d.deviceId) };
      };
      // One pushing tablet per copy; each sends its own batches in turn, but the two copies append at the same time.
      const pushers = { a: { ...(await signedIn()), n: 1000, queue: Promise.resolve() }, b: { ...(await signedIn()), n: 2000, queue: Promise.resolve() } };
      const push = async (via: Copy, count: number) => {
        const p = pushers[via];
        const events = Array.from({ length: count }, () => admitOn(p.d, p.n++));
        const r = await copies[via].inject({ method: 'POST', url: '/api/v1/events', headers: { ...CSRF, cookie: p.cookie }, payload: { deviceId: p.d.deviceId, events } });
        expect(r.json().results?.map((x: { status: string }) => x.status)).toEqual(events.map(() => 'appended'));
      };
      const tablets = [tablet((await signedIn()).cookie, 'a'), tablet((await signedIn()).cookie, 'b')];
      try {
        let head = 0;
        for (const s of steps) {
          if (s.do === 'append') {
            head += s.count;
            const p = pushers[s.via];
            p.queue = p.queue.then(() => push(s.via, s.count));
            p.queue.catch(() => undefined); // reported by the await below
          } else if (s.do === 'reconnect') await tablets[s.who]?.reconnect(s.to);
          else await sleep(s.ms);
        }
        await Promise.all([pushers.a.queue, pushers.b.queue]);

        const deadline = Date.now() + 3000;
        while (Date.now() < deadline && tablets.some((t) => t.got.length < head && t.errors.length === 0)) await sleep(10);
        await sleep(2 * POLL_MS); // time for a repeated entry to show up
        const want = Array.from({ length: head }, (_, i) => i + 1);
        for (const t of tablets) expect({ errors: t.errors, got: t.got }).toEqual({ errors: [], got: want });
      } finally {
        await Promise.allSettled([pushers.a.queue, pushers.b.queue]);
        await Promise.all(tablets.map((t) => t.stop()));
      }
    }),
    // WDB_PROP_SEED replays a failure or tries another seed, as in packages/shared/test/prop/fc.ts.
    // The time limit ends a slow search for a smaller failing case before the test timeout, which would hide the seed.
    // markInterruptAsFailure: a machine too slow for all 40 runs must fail, not pass with fewer.
    { seed: Number(process.env.WDB_PROP_SEED ?? 42), numRuns: 40, interruptAfterTimeLimit: 60_000, markInterruptAsFailure: true },
  );
}, 120_000);
