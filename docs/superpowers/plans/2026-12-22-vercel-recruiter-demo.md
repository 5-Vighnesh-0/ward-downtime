# Recruiter Demo on Vercel Implementation Plan

> **For agentic workers:** this plan runs through `ao` (claude-swarm). Stages run in order: **Stage 0** (owner + orchestrator), **Stage 1** (2 programmer sessions, P1 and P2, in parallel), **Stage 2** (2 tester sessions, T1 and T2, in parallel), **Stage 3** (5 reviewer sessions, R1–R5, in parallel), **Stage 4** (orchestrator fixes and opens the PR). Steps use checkbox (`- [ ]`) syntax. Spec: `docs/superpowers/specs/2026-12-22-vercel-recruiter-demo-design.md`.

**Goal:** a full copy of the app (tablet app, Fastify server, Neon Postgres) runs on Vercel as the recruiter demo (FR-17), with the demo safeguards (SEC-33), while the ward-local install stays unchanged.

**Architecture:** the existing `buildApp` runs as one Vercel Function behind `/api/*`; the built tablet app is static on Vercel's CDN; Neon Postgres is the database. Demo mode (`demo: true` in `AppOptions`) adds one-tap sign-in, auto-approval, blocked actions, scheduled-job routes and a stream that also polls Postgres so live updates cross server copies.

**Tech Stack:** TypeScript strict, pnpm + Turborepo, Fastify 5, Drizzle + pg, Postgres 16 (Neon), React 19 + Vite PWA, Dexie, Vitest, fast-check, Playwright.

## Global Constraints

- Work only in this worktree, on branch `feat/vercel-demo`. Never touch `main` or force-push.
- Read `CLAUDE.md`, `prd.md`, `security.md` first. SYNTHETIC DATA ONLY: never real-looking names, MRNs, DOBs, SSNs. `pnpm check:synthetic` must pass.
- Do not reopen locked decisions: event log, server ordering, one patient per bed, human conflict resolution, no CRDT, no last-write-wins. Ordering never depends on client clocks.
- No new dependencies. Allowed: what `package.json` files already have. Ask the orchestrator before anything else.
- No secrets in code, docs or examples; use placeholders like `<CRON_SECRET>`.
- The ward install must behave exactly as today when `demo` is unset: every new behaviour is behind an `AppOptions` field that `apps/server/src/main.ts` does not set.
- Commit messages name requirement IDs, e.g. `feat(server): demo sign-in (FR-17, SEC-33)`. No attribution lines. Commit with explicit paths, never `git add -A` or `git add .` (the `ao` section appended to `CLAUDE.md` must never be committed; `root_ca.crt` and `.claude/` stay untracked).
- Before declaring a task done: `pnpm typecheck`, `pnpm lint`, `pnpm test` (needs `docker compose up -d db-test`), `pnpm check:synthetic` all pass.
- Error shape stays `{ error: { code, message } }`. New code: `DEMO_BLOCKED` (403, message `Not available in the demo`).
- Exact names used across tasks (do not rename):
  - `AppOptions.demo?: boolean`, `AppOptions.cronSecret?: string`, `AppOptions.onDemoReset?: () => Promise<void>`, `AppOptions.streamPollMs?: number`, `AppOptions.streamMaxMs?: number`
  - `apps/server/src/demo.ts`: `DEMO_STAFF`, `DemoRole`, `assertDemoWard(ward)`, `DEMO_HOSPITAL`, `DEMO_ACCENT`, `DEMO_BAYS`
  - `apps/server/src/demo-seed.ts`: `resetDemo(owner: pg.Pool, ownerDb: Db, ward: string): Promise<void>`
  - Routes: `POST /api/v1/demo/signin`, `GET /api/v1/cron/reset`, `GET /api/v1/cron/verify-chain`
  - SSE frame `event: reconnect` (server closes the stream on purpose; the tablet reconnects at once)
  - `Branding.demo?: boolean` in `packages/shared/src/branding.ts`
  - Tablet: `demoSignIn(db, net, role)` in `apps/web/src/sync/device.ts`; `offlineSwitch(net)` in `apps/web/src/sync/device.ts`

---

## Stage 0 — Test deploy (owner + orchestrator, before Stage 1 merges Task 5)

### Task 0: Settle how Vercel runs the server

**Owner does:** creates the Vercel account and project from this repo (root directory = repo root), adds the Neon integration (one database, region next to the function), and tells the orchestrator when done. Claude cannot sign up or pay.

**Orchestrator does, with the owner's approval for the deploy:**
- [ ] Deploy a throwaway preview with a one-file `api/index.ts` that answers `{ ok: true, url: req.url }` and a `vercel.json` rewrite `{ "source": "/api/(.*)", "destination": "/api" }`.
- [ ] Record in shared context (`claude-swarm context add`): (a) does `req.url` inside the function keep the original path (`/api/v1/...`)? (b) do `.ts` import specifiers (`../apps/server/src/app.ts`) and the `@wdb/shared` workspace link resolve in the bundle? (c) which header carries the client IP, and does Fastify `trustProxy` with `proxyHops: 1` give the right `req.ip`? (d) can SQL `CREATE ROLE` run on Neon as the owner (the `wdb_app` role)?
- [ ] If (a) or (b) fails, tell P1 before Task 5 so the entry adapts (for example importing a pre-built bundle). Delete the throwaway deployment.

---

## Stage 1 — Programmers (P1 server, P2 tablet + deploy config; run in parallel, files do not overlap)

### Task 1 (P1): Demo options, start-up safeguard, blocked actions

**Files:**
- Create: `apps/server/src/demo.ts`
- Modify: `apps/server/src/app.ts` (AppOptions; buildApp start; `onRequest` of 6 routes)
- Test: `apps/server/test/demo.test.ts`

**Interfaces:**
- Produces: `DEMO_STAFF`, `DemoRole`, `assertDemoWard`, `DEMO_HOSPITAL`, `DEMO_ACCENT`, `DEMO_BAYS`; `AppOptions.demo`.

- [ ] **Step 1: Write the failing tests** in `apps/server/test/demo.test.ts`:

```ts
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

const BLOCKED: [string, string, (id: string) => object | undefined][] = [
  ['POST', '/api/v1/admin/devices/00000000-0000-4000-8000-000000000000/revoke', () => undefined],
  ['PATCH', '/api/v1/admin/staff/S-0002', () => ({ status: 'disabled' })],
  ['PUT', '/api/v1/admin/branding', () => ({ hospitalName: 'X', accent: '#1d4ed8', bays: null })],
  ['POST', '/api/v1/recovery/queue-import', (id) => ({ deviceId: id, events: [] })],
  ['POST', '/api/v1/recovery/end', () => undefined],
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
```

- [ ] **Step 2: Run to see it fail:** `pnpm --filter @wdb/server exec vitest run test/demo.test.ts` → FAIL (`demo` is not an `AppOptions` field; no `DEMO_BLOCKED`).

- [ ] **Step 3: Create `apps/server/src/demo.ts`:**

```ts
// Recruiter demo (FR-17, SEC-33). Only used when AppOptions.demo is set; main.ts (the ward install) never sets it.
import type { Bays } from '@wdb/shared';

export const DEMO_STAFF = { admin: 'S-0901', charge: 'S-0902', nurse: 'S-0903' } as const;
export type DemoRole = keyof typeof DEMO_STAFF;
export const DEMO_HOSPITAL = 'Demo General Hospital';
export const DEMO_ACCENT = '#0e7490';
export const DEMO_BAYS: Bays = [
  { name: 'Bay A', beds: ['B01', 'B02', 'B03', 'B04', 'B05', 'B06'] },
  { name: 'Bay B', beds: ['B07', 'B08', 'B09', 'B10', 'B11', 'B12'] },
];

/** SEC-33: a demo server must never be mistaken for a ward server. */
export function assertDemoWard(ward: string | null): void {
  if (!ward?.startsWith('Demo')) throw new Error('Demo mode needs WDB_WARD_NAME starting with "Demo" (SEC-33)');
}
```

- [ ] **Step 4: Edit `apps/server/src/app.ts`.** Add to `AppOptions` (after `proxyHops`):

```ts
  demo?: boolean; // FR-17 recruiter demo (Vercel entry only); never set by main.ts
  cronSecret?: string; // demo scheduled jobs: Authorization: Bearer <secret>
  onDemoReset?: () => Promise<void>; // demo nightly reset (needs the owner role, so the entry provides it)
  streamPollMs?: number; // also look for new entries on a timer, so updates cross server copies (Vercel)
  streamMaxMs?: number; // close each stream before the platform's time limit; the tablet reconnects
```

At the top of `buildApp`, before `Fastify(...)`:

```ts
  if (opts.demo) assertDemoWard(opts.ward ?? null);
```

After `const monitor = ...` add:

```ts
  if (opts.demo) app.log.warn({ event: 'demo_mode' }, 'Demo mode: one-tap sign-in and auto-approval are on (SEC-33)');
```

Next to `requireSession`, add:

```ts
  // SEC-33: in the public demo, refuse actions that could lock other visitors out until the nightly reset.
  const notInDemo = async (_req: FastifyRequest, reply: FastifyReply) => {
    if (opts.demo) return deny(reply, 403, 'DEMO_BLOCKED', 'Not available in the demo');
  };
```

Change `onRequest: admin` to `onRequest: [admin, notInDemo]` on exactly these routes: `POST /api/v1/admin/devices/:id/revoke`, `PATCH /api/v1/admin/staff/:id`, `PUT /api/v1/admin/branding`, `PUT /api/v1/admin/branding/logo`, `POST /api/v1/recovery/queue-import`, `POST /api/v1/recovery/end`. Import `assertDemoWard` from `./demo.ts`.

- [ ] **Step 5: Run:** `pnpm --filter @wdb/server exec vitest run test/demo.test.ts` → PASS; then `pnpm --filter @wdb/server test` → all PASS.
- [ ] **Step 6: Commit:** `git add apps/server/src/demo.ts apps/server/src/app.ts apps/server/test/demo.test.ts && git commit -m "feat(server): demo mode safeguards and blocked actions (FR-17, SEC-33)"`

### Task 2 (P1): One-tap sign-in, auto-approval, branding `demo` flag and ETag

**Files:**
- Modify: `apps/server/src/app.ts`
- Modify: `packages/shared/src/branding.ts` (add `demo?: boolean` to `Branding`)
- Test: `apps/server/test/demo.test.ts` (append), `apps/server/test/branding.test.ts` (append)

**Interfaces:**
- Consumes: `DEMO_STAFF`, `DemoRole` (Task 1).
- Produces: `POST /api/v1/demo/signin {role}` → `201 { staffId, role, expiresAt, offlineUntil }` + `wdb_sid` cookie (same shape as `POST /api/v1/sessions`); `GET /api/v1/branding` → `Branding & { demo: boolean }` with `ETag`; 304 on matching `If-None-Match`.

- [ ] **Step 1: Append failing tests** to `apps/server/test/demo.test.ts` (reuse its imports; add `deviceSig` from `./support.ts`):

```ts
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

  it('approves new tablets on enrolment in demo mode only', async () => {
    for (const demo of [true, false]) {
      await reset(owner);
      const app = buildApp(app_.db, { origin: ORIGIN, demo, ward: 'Demo Ward' });
      try {
        const deviceId = crypto.randomUUID();
        const r = await app.inject({ method: 'POST', url: '/api/v1/devices', headers: CSRF, payload: { deviceId, publicKey: 'A'.repeat(43), label: 'Demo tablet' } });
        expect(r.statusCode).toBe(202);
        const { rows } = await owner.query('SELECT status FROM devices WHERE device_id = $1', [deviceId]);
        expect(rows[0].status).toBe(demo ? 'active' : 'pending');
      } finally {
        await app.close();
      }
    }
  });
});
```

Append to `apps/server/test/branding.test.ts`, **before** the rate-limit test (which must stay last):

```ts
  it('sends an ETag and answers 304 when the tablet already has this branding', async () => {
    const first = await app.inject({ method: 'GET', url: '/api/v1/branding' });
    const etag = String(first.headers.etag);
    expect(etag).toMatch(/^"[0-9a-f]{16}"$/);
    expect(first.json().demo).toBe(false);
    const again = await app.inject({ method: 'GET', url: '/api/v1/branding', headers: { 'if-none-match': etag } });
    expect(again.statusCode).toBe(304);
    await put('admin', '/api/v1/admin/branding', SETTINGS);
    const changed = await app.inject({ method: 'GET', url: '/api/v1/branding', headers: { 'if-none-match': etag } });
    expect(changed.statusCode).toBe(200);
    expect(changed.headers.etag).not.toBe(etag);
  });
```

Also update the existing `'starts empty and is readable without signing in'` expectation to include `demo: false`.

- [ ] **Step 2: Run to see them fail:** `pnpm --filter @wdb/server exec vitest run test/demo.test.ts test/branding.test.ts` → FAIL.

- [ ] **Step 3: Implement in `apps/server/src/app.ts`.**
  1. Extract the success tail of `signInOn` (from `const token = newToken();` to the `return reply.code(201)...`) into `async function startSession(req, reply, deviceId: string, staffId: string, role: Role, auditCode?: string)`; `signInOn` calls it. The audit row gets `code: auditCode` when given.
  2. Enrolment: give the route config `{ rateLimit: { max: 10, timeWindow: '1 hour', groupId: 'enrol' } }`. After the `DEVICE_ENROLL` audit, add:

```ts
      if (opts.demo) {
        await approveDevice(db, b.data.deviceId, null); // FR-17: no approver in the public demo
        await audit(req, { deviceId: b.data.deviceId, action: 'DEVICE_APPROVE', outcome: 'ok', code: 'demo' });
      }
```

  3. Register the demo sign-in route only when `opts.demo` (so it is a plain 404 otherwise):

```ts
    if (opts.demo) {
      const DemoSignIn = z.strictObject({ role: z.enum(['admin', 'charge', 'nurse']) });
      api.post('/api/v1/demo/signin', { config: { rateLimit: { max: 10, timeWindow: '1 hour', groupId: 'enrol' } } }, async (req, reply) => {
        const b = DemoSignIn.safeParse(req.body);
        if (!b.success) return reply.code(422).send(error('VALIDATION_FAILED', 'Invalid role', z.flattenError(b.error)));
        const dev = await signingDevice(req);
        if (!dev) return deny(reply, 401, 'DEVICE_SIG_INVALID', 'Bad device signature');
        if (dev.status !== 'active') return deny(reply, 403, 'DEVICE_NOT_ACTIVE', 'Device not active');
        const staffId = DEMO_STAFF[b.data.role];
        const [s] = await db.select({ status: staff.status }).from(staff).where(eq(staff.staffId, staffId));
        if (s?.status !== 'active') return deny(reply, 503, 'DEMO_NOT_SEEDED', 'Demo data is being reset; try again in a minute');
        return startSession(req, reply, dev.deviceId, staffId, b.data.role, 'demo');
      });
    }
```

  `groupId` is a documented `@fastify/rate-limit` option (README line 160): both routes share one counter per client.
  4. Branding read with ETag (replace the current `api.get('/api/v1/branding', ...)`):

```ts
    api.get('/api/v1/branding', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
      const body = { ...(await readBranding(db, ward)), demo: opts.demo === true };
      const etag = `"${createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 16)}"`;
      reply.header('etag', etag);
      if (req.headers['if-none-match'] === etag) return reply.code(304).send();
      return body;
    }); // tablets poll once a minute and send If-None-Match themselves (responses are no-store)
```

  5. In `packages/shared/src/branding.ts` add to `interface Branding`: `demo?: boolean; // FR-17: true only on the recruiter demo`.
- [ ] **Step 4: Run:** the two test files, then `pnpm --filter @wdb/server test` and `pnpm typecheck` → PASS.
- [ ] **Step 5: Commit:** `git add apps/server/src/app.ts packages/shared/src/branding.ts apps/server/test/demo.test.ts apps/server/test/branding.test.ts && git commit -m "feat(server): one-tap demo sign-in, auto-approval, branding ETag (FR-16, FR-17, SEC-33)"`

### Task 3 (P1): Stream polling and planned close

**Files:**
- Modify: `apps/server/src/stream.ts`, `apps/server/src/app.ts` (pass the two options)
- Test: `apps/server/test/stream.test.ts` (append)

**Interfaces:**
- Consumes: `AppOptions.streamPollMs`, `AppOptions.streamMaxMs` (Task 1).
- Produces: SSE frame `event: reconnect\ndata: {}\n\n` written just before a planned close.

- [ ] **Step 1: Append failing tests** to `apps/server/test/stream.test.ts`, following that file's existing pattern (`app.listen({ port: 0 })`, `fetch` with a cookie, read frames). Two tests:
  1. *Across copies:* build a second app `b = buildApp(app_.db, { origin: ORIGIN, streamPollMs: 200 })`, listen on port 0; open the stream on `b`; push one event through the first app (`POST /api/v1/events`); expect an `event: appended` frame with that `serverSeq` on `b`'s stream within 2 s. Close `b` in `finally`.
  2. *Planned close:* `buildApp(..., { streamMaxMs: 300 })`; open the stream; expect the text `event: reconnect` and then the body to end within 2 s.
- [ ] **Step 2: Run:** `pnpm --filter @wdb/server exec vitest run test/stream.test.ts` → the 2 new tests FAIL.
- [ ] **Step 3: Implement in `apps/server/src/stream.ts`:** add to `StreamOptions`:

```ts
  pollMs?: number | undefined; // Vercel: also look for new entries on a timer (another server copy may have appended)
  maxMs?: number | undefined; // Vercel: end the stream before the function time limit; the tablet reconnects at once
```

In `handle`, after `const ping = setInterval(...)`:

```ts
    const poll = opts.pollMs ? setInterval(onAppend, opts.pollMs) : undefined;
    const planned = opts.maxMs
      ? setTimeout(() => {
          res.write('event: reconnect\ndata: {}\n\n');
          close();
        }, opts.maxMs)
      : undefined;
```

and in `close()` add `clearInterval(poll); clearTimeout(planned);` next to `clearInterval(ping)`. `ping`, `poll` and `planned` must be declared before `close` can run: move `const close = ...` below them or declare them with `let` above `close` (keep the existing ordering guarantee that `bus.on` runs before the first flush).
In `app.ts`: `createStreams(db, bus, { backlog: ..., pingMs: ..., pollMs: opts.streamPollMs, maxMs: opts.streamMaxMs })`.
- [ ] **Step 4: Run:** `stream.test.ts` then the whole server suite → PASS.
- [ ] **Step 5: Commit:** `git add apps/server/src/stream.ts apps/server/src/app.ts apps/server/test/stream.test.ts && git commit -m "feat(server): stream polling and planned close for serverless copies (FR-17)"`

### Task 4 (P1): Demo seed, nightly reset and scheduled-job routes

**Files:**
- Create: `apps/server/src/demo-seed.ts`
- Modify: `apps/server/src/app.ts` (cron routes)
- Test: `apps/server/test/demo-seed.test.ts`

**Interfaces:**
- Consumes: `DEMO_STAFF`, `DEMO_HOSPITAL`, `DEMO_ACCENT`, `DEMO_BAYS` (Task 1); `appendBatch`, `approveDevice`, `runMigrations`, `signingInput`, `formatHlc`/`nextHlc` from `@wdb/shared`.
- Produces: `resetDemo(owner, ownerDb, ward)`; routes `GET /api/v1/cron/reset` and `GET /api/v1/cron/verify-chain`, registered only when `opts.demo && opts.cronSecret`.

- [ ] **Step 1: Write failing tests** in `apps/server/test/demo-seed.test.ts`:
  1. `resetDemo` on a database holding extra rows (an extra staff member, an event) leaves exactly: staff `S-0901` admin, `S-0902` charge, `S-0903` nurse (all `active`); one `ward_settings` row with `hospital_name = 'Demo General Hospital'`, `accent = '#0e7490'`, a PNG `logo`, bays equal to `DEMO_BAYS`; a log whose first event is `WARD_CONFIGURED` with 12 beds `B01`..`B12`, followed by 6 `ADMIT` events; and `verifyChain` returns ok.
  2. Every seeded patient label passes the synthetic check: import `scanText` from `tools/src/synthetic-check.ts` and expect no findings for the joined labels.
  3. Cron routes: with `buildApp(app_.db, { origin: ORIGIN, demo: true, ward: 'Demo Ward', cronSecret: 'test-secret', onDemoReset: spy })`: `GET /api/v1/cron/reset` without a header → 401; with `Authorization: Bearer wrong` → 401; with `Bearer test-secret` → 200 and `spy` called once. `GET /api/v1/cron/verify-chain` with the secret → 200 and the body `toMatchObject({ ok: true })` (the `ChainResult` from `apps/server/src/chain.ts`). With `demo` unset (same options otherwise) both → 404.
- [ ] **Step 2: Run:** `pnpm --filter @wdb/server exec vitest run test/demo-seed.test.ts` → FAIL.
- [ ] **Step 3: Create `apps/server/src/demo-seed.ts`.** Contents, in order:
  - `DEMO_PATIENTS`: 6 fictional labels made of a given name and a surname that are obviously synthetic (pick from `pnpm seed --patients 6 --seed 7` output and paste; `pnpm check:synthetic` must pass).
  - `plainLogoPng(): Buffer`: a 64×64 solid `DEMO_ACCENT` PNG built with `node:zlib` `deflateSync` (PNG signature, IHDR 8-bit RGB, one IDAT of 64 rows each `0x00` + 64×RGB, IEND; CRC32 per chunk via a small table function). No text, no resemblance to any real hospital.
  - `export async function resetDemo(owner: pg.Pool, ownerDb: Db, ward: string): Promise<void>`:
    1. `assertDemoWard(ward)` (never wipe a ward server).
    2. `await runMigrations(ownerDb)`.
    3. `TRUNCATE events, audit_log, sessions, devices, staff, ward_settings RESTART IDENTITY CASCADE` and reset `log_head` exactly as `apps/server/test/support.ts` `reset()` does.
    4. Insert the 3 demo staff with `hashPin(randomBytes(16).toString('hex'))` (nobody knows the PIN; one-tap only), display names `Demo admin`, `Demo charge nurse`, `Demo nurse`.
    5. Insert the `ward_settings` row (id 1, `DEMO_HOSPITAL`, `DEMO_ACCENT`, `plainLogoPng()`, `image/png`, `DEMO_BAYS`, `updated_by = 'S-0901'`).
    6. Create a seed device: `generateKeyPairSync('ed25519')`, insert into `devices` (label `Demo seed`), `approveDevice(ownerDb, id, null)`, and insert a `sessions` row for `S-0901` on it (appends require the staff to have signed in on that tablet, SEC-18).
    7. Build signed events exactly like `signed()` in `apps/server/test/support.ts` (fields `v, eventId, type, deviceId, deviceSeq, staffId, basedOn, hlc, clientTime, payload, sig`; `sig` = Ed25519 over `signingInput(e)`), with `hlc` from `formatHlc(nextHlc(...))` of `@wdb/shared` (display only; ordering is the server's). Events: `WARD_CONFIGURED { beds: B01..B12, label "Bed n" }`, then 6 `ADMIT { patientId: \`T-${tempPrefix}-000n\`, label, bedId }` into beds B01, B02, B04, B07, B08, B10 (`tempPrefix` is what `approveDevice` returned).
    8. `const out = await appendBatch(ownerDb, deviceId, events)`; throw if any result is not `appended`.
  - Cron routes in `app.ts`, inside the `api` plugin:

```ts
    if (opts.demo && opts.cronSecret) {
      const expected = Buffer.from(`Bearer ${opts.cronSecret}`);
      const cron = async (req: FastifyRequest, reply: FastifyReply) => {
        const got = Buffer.from(String(req.headers.authorization ?? ''));
        if (got.length !== expected.length || !timingSafeEqual(got, expected)) return deny(reply, 401, 'CRON_UNAUTHORIZED', 'Not allowed');
      };
      api.get('/api/v1/cron/reset', { onRequest: cron }, async () => {
        await opts.onDemoReset?.();
        return { ok: true };
      });
      api.get('/api/v1/cron/verify-chain', { onRequest: cron }, async () => app.checkChain());
    }
```

  (Vercel Cron calls with `GET` and `Authorization: Bearer <CRON_SECRET>`. The `onSend` hook already sets `cache-control: no-store`.)
- [ ] **Step 4: Run:** `demo-seed.test.ts`, the server suite, `pnpm check:synthetic` → PASS.
- [ ] **Step 5: Commit:** `git add apps/server/src/demo-seed.ts apps/server/src/app.ts apps/server/test/demo-seed.test.ts && git commit -m "feat(server): demo seed, nightly reset and scheduled-job routes (FR-17, SEC-33)"`

### Task 5 (P1): Vercel function entry and build-time migrations

**Files:**
- Create: `api/index.ts` (repo root; Vercel serves functions from `/api`)
- Modify: `apps/server/src/migrate.ts` (also accept `WDB_APP_PASSWORD`), root `package.json` (`vercel-build` script), `tsconfig` include if `api/` is not type-checked yet
- Test: `apps/server/test/demo-seed.test.ts` (append one entry smoke test)

**Interfaces:**
- Consumes: everything from Tasks 1–4; Stage 0 findings (shared context).
- Produces: default-exported Node handler `(req, res) => void`; `export const config = { maxDuration: 300 }`.

- [ ] **Step 1: Read Stage 0's findings** (`claude-swarm context show`). If `.ts` imports or the workspace link did not bundle, ask the orchestrator before writing the entry.
- [ ] **Step 2: Write `api/index.ts`:**

```ts
// Vercel Function for the recruiter demo (FR-17). The ward install uses apps/server/src/main.ts instead.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { buildApp } from '../apps/server/src/app.ts';
import { createDb } from '../apps/server/src/db.ts';
import { resetDemo } from '../apps/server/src/demo-seed.ts';

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is required`);
  return v;
};
const ward = env('WDB_WARD_NAME');
const { db } = createDb(env('DATABASE_URL')); // wdb_app role, Neon pooled connection
const MAX_MS = 300_000; // keep in step with config.maxDuration

const app = buildApp(db, {
  origin: env('WDB_ORIGIN'),
  ward,
  demo: env('WDB_DEMO') === '1',
  cronSecret: env('CRON_SECRET'),
  onDemoReset: async () => {
    const owner = createDb(env('DATABASE_OWNER_URL')); // direct connection; only the nightly job opens it
    try {
      await resetDemo(owner.pool, owner.db, ward);
    } finally {
      await owner.pool.end();
    }
  },
  streamPollMs: Number(process.env.WDB_STREAM_POLL_MS ?? 2000),
  streamMaxMs: MAX_MS - 15_000,
  proxyHops: 1, // confirmed in Stage 0
  log: { level: process.env.LOG_LEVEL ?? 'info' },
});
// shortcut: request limits are counted in memory per server copy, so a client spread across copies gets a few
// times the limit; acceptable for the synthetic-data demo (security.md §5), move them to Postgres if abused.
// SEC-10: check the chain once per server copy; the daily cron covers the rest.
const ready = app.ready().then(() => app.checkChain().catch((e: unknown) => app.log.error({ event: 'chain_verify', error: String(e) })));

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await ready;
  app.server.emit('request', req, res);
}
export const config = { maxDuration: MAX_MS / 1000 };
```

- [ ] **Step 3: `apps/server/src/migrate.ts`:** after the `WDB_APP_PASSWORD_FILE` block, accept the password from `process.env.WDB_APP_PASSWORD` too (same `format(... %L ...)` query; file wins if both are set). Root `package.json` script: `"vercel-build": "pnpm --filter @wdb/web build && DATABASE_URL=\"$DATABASE_OWNER_URL\" pnpm --filter @wdb/server migrate"`.
- [ ] **Step 4: Smoke test:** append to `demo-seed.test.ts` a test that sets the env vars to the test database (`DATABASE_URL=APP_URL`, `DATABASE_OWNER_URL=OWNER_URL`, `WDB_WARD_NAME='Demo Ward'`, `WDB_DEMO='1'`, `WDB_ORIGIN=ORIGIN`, `CRON_SECRET='s'`), dynamically imports `../../../api/index.ts`, serves `handler` with `http.createServer` on port 0, and checks `GET /api/v1/branding` → 200 with `demo: true`.
- [ ] **Step 5: Run** the server suite and `pnpm typecheck` → PASS. **Commit:** `git add api/index.ts apps/server/src/migrate.ts package.json apps/server/test/demo-seed.test.ts && git commit -m "feat(deploy): Vercel function entry and build-time migrations (FR-17)"`

### Task 6 (P2): Tablet demo mode, Go offline, reconnect frame, branding ETag

**Files:**
- Modify: `apps/web/src/sync/device.ts` (`demoSignIn`, `offlineSwitch`), `apps/web/src/sync/engine.ts` (`event: reconnect`), `apps/web/src/screens/Access.tsx` (Try-as buttons), `apps/web/src/App.tsx` (demo line, switch, pass `demo`), `apps/web/src/ui/branding.ts` (send `If-None-Match`, keep cache on 304), `apps/web/src/sync/db.ts` (`Meta.brandingEtag?: string`), `apps/web/src/copy.en.ts`
- Test: `apps/web/test/demo.test.ts`

**Interfaces:**
- Consumes: `POST /api/v1/demo/signin`, `Branding.demo`, SSE `event: reconnect`, `ETag` (Tasks 2–3).
- Produces: `demoSignIn(db: WdbDb, net: Net, role: 'nurse' | 'charge' | 'admin'): Promise<{ staffId: string; role: Role; expiresAt: string }>`; `offlineSwitch(net: Net): { net: Net; set(offline: boolean): void; offline(): boolean }`.

- [ ] **Step 1: Write failing tests** in `apps/web/test/demo.test.ts` (Vitest + `fake-indexeddb`, like the existing web tests):
  1. `offlineSwitch`: while `set(true)`, `net.fetch` rejects with `TypeError('offline (demo switch)')` and the inner fetch is never called; after `set(false)` requests pass through.
  2. `demoSignIn` posts `{ role }` to `/api/v1/demo/signin` with an `x-wdb-device-sig` header and stores `db.session` `{ id: 'current', staffId, role, expiresAt }` from the reply (fake `Net` returning a 201 JSON body).
  3. Branding: `refreshBranding` sends `If-None-Match` with the stored ETag; on 304 it keeps the cached branding; on 200 it stores the new branding and ETag.
  4. Engine: a stream body that sends `event: reconnect` then ends makes `connect()` reopen the stream at once and does not count a failure (three planned closes in a row must not switch to polling). Follow the engine test pattern in `apps/web/test/` (grep for `connect(` in existing tests).
- [ ] **Step 2: Run:** `pnpm --filter @wdb/web exec vitest run test/demo.test.ts` → FAIL.
- [ ] **Step 3: Implement.**
  - `device.ts`:

```ts
/** FR-17 demo: one tap signs in as that role's demo staff member. Same session storage as signIn. */
export async function demoSignIn(db: WdbDb, net: Net, role: 'nurse' | 'charge' | 'admin'): Promise<{ staffId: string; role: Role; expiresAt: string }> {
  const { meta, pair } = await deviceKey(db);
  const sig = await deviceSigHeader(meta.deviceId, pair.privateKey, 'POST', '/api/v1/demo/signin', net.now());
  const res = await request(net, 'POST', '/api/v1/demo/signin', { role }, { 'x-wdb-device-sig': sig });
  const s = (await res.json()) as { staffId: string; role: Role; expiresAt: string };
  await db.session.put({ id: 'current', staffId: s.staffId, role: s.role, expiresAt: s.expiresAt });
  return s;
}

/** FR-17 demo "Go offline": the tablet behaves exactly as with no network until switched back. */
export function offlineSwitch(inner: Net): { net: Net; set(offline: boolean): void; offline(): boolean } {
  let off = false;
  const net: Net = { ...inner, fetch: (input, init) => (off ? Promise.reject(new TypeError('offline (demo switch)')) : inner.fetch(input, init)) };
  return { net, set: (v) => void (off = v), offline: () => off };
}
```

  - `engine.ts` `#read`: return a value: `'reconnect'` when a frame has `f.event === 'reconnect'` (return immediately), otherwise as today. In `connect()`, after `await this.#read(res.body)`, if the result is `'reconnect'` then `continue` (skip the failure count and the backoff).
  - `App.tsx`: wrap `browserNet()` once: `const offline = offlineSwitch(browserNet()); const net = offline.net;`. When `branding.demo`: render under the top bar a line `<p role="note">Demo · synthetic data · resets every night</p>` and a `Button` with `pressed={isOffline}` labelled `Go offline` / `Go back online`; switching back calls `engine.retryStream()` and `engine.push()`. Pass `demo={branding.demo === true}` to `SignInScreen`.
  - `Access.tsx` `SignInScreen`: new prop `demo?: boolean`. When true, show above the staff-ID form a `fieldset` with legend `Try the demo` and three `Button`s: `Try as nurse`, `Try as charge nurse`, `Try as admin`, each calling `demoSignIn(p.db, p.net, role)` then `p.onSignedIn()`; on `ApiError` show `copy.demoSignInFailed`.
  - `ui/branding.ts`: send `If-None-Match: <meta.brandingEtag>` when present; on 304 return the cached branding; on 200 store branding and `res.headers.get('etag')`.
  - `copy.en.ts`: `demoLine`, `goOffline`, `goOnline`, `tryAs(role)`, `demoSignInFailed: 'Could not start the demo. Try again in a minute.'`.
- [ ] **Step 4: Run:** `pnpm --filter @wdb/web test`, `pnpm typecheck`, `pnpm lint` → PASS.
- [ ] **Step 5: Commit:** `git add apps/web/src/sync/device.ts apps/web/src/sync/engine.ts apps/web/src/screens/Access.tsx apps/web/src/App.tsx apps/web/src/ui/branding.ts apps/web/src/sync/db.ts apps/web/src/copy.en.ts apps/web/test/demo.test.ts && git commit -m "feat(web): demo sign-in, Go offline switch, reconnect frame, branding ETag (FR-16, FR-17)"`

### Task 7 (P2): Vercel config, live check script, runbook and docs

**Files:**
- Create: `vercel.json`, `deploy/check-vercel.sh`, `docs/runbooks/RB-DEMO.md`
- Modify: `design.md` (§5, §5.6, §9, §11), `README.md`, `CLAUDE.md` (layout: `api/` and `vercel.json`; commands: `deploy/check-vercel.sh`) — edit only the project text, never the `ao` section

**Interfaces:**
- Consumes: routes and env names from Tasks 1–5.

- [ ] **Step 1: `vercel.json`** (headers copied from `deploy/Caddyfile`; keep them identical):

```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "buildCommand": "pnpm vercel-build",
  "outputDirectory": "apps/web/dist",
  "installCommand": "pnpm install --frozen-lockfile",
  "rewrites": [{ "source": "/api/(.*)", "destination": "/api" }],
  "crons": [
    { "path": "/api/v1/cron/reset", "schedule": "0 3 * * *" },
    { "path": "/api/v1/cron/verify-chain", "schedule": "30 3 * * *" }
  ],
  "headers": [
    {
      "source": "/(.*)",
      "headers": [
        { "key": "Strict-Transport-Security", "value": "max-age=31536000" },
        { "key": "Content-Security-Policy", "value": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'" },
        { "key": "X-Content-Type-Options", "value": "nosniff" },
        { "key": "Referrer-Policy", "value": "no-referrer" },
        { "key": "Permissions-Policy", "value": "camera=(), microphone=(), geolocation=()" },
        { "key": "Cross-Origin-Opener-Policy", "value": "same-origin" }
      ]
    },
    { "source": "/(index.html|sw.js|manifest.webmanifest)", "headers": [{ "key": "Cache-Control", "value": "no-cache" }] }
  ]
}
```

  Adjust the rewrite only if Stage 0 found that `req.url` is not preserved. Check the app shell paths against `deploy/Caddyfile`'s `@shell` matcher and copy them exactly.
- [ ] **Step 2: `deploy/check-vercel.sh <https-url>`** (bash, `set -euo pipefail`, `curl -sS`): mirrors `deploy/check-tls.sh`'s header checks (HSTS, CSP default-src/script-src self, frame-ancestors none, object-src none, no `unsafe-`, nosniff, Referrer-Policy, Permissions-Policy, COOP, shell `no-cache`), plus: HTTP → HTTPS redirect, `GET /api/v1/branding` has `"demo":true`, `GET /api/v1/stream` without a cookie → 401, `GET /api/v1/cron/reset` without a secret → 401. Print `ok   <check>` / `FAIL <check>` like `check-tls.sh`; exit 1 on any FAIL.
- [ ] **Step 3: `docs/runbooks/RB-DEMO.md`:** owner steps (Vercel account, import the repo with root directory = repo root, add the Neon integration, settings table with every env name from Global Constraints and `WDB_APP_PASSWORD`, `DATABASE_OWNER_URL` = direct, `DATABASE_URL` = `wdb_app` on the pooled host), first deploy, run `GET /api/v1/cron/reset` once with the secret to seed, `deploy/check-vercel.sh`, rotating `CRON_SECRET`, taking the demo down (remove the project; delete the Neon database). Plain, short sentences; costs NOT VERIFIED.
- [ ] **Step 4: Docs:** `design.md` §5 (3 routes, `DEMO_BLOCKED`), §5.6 (`streamPollMs`, `streamMaxMs`, `event: reconnect`), §9 (demo mode, SEC-33), §11 (Vercel as a second deployment beside the ward install); `README.md` one line under the intro: the demo runs on Vercel, link added once live (no placeholder URL); `CLAUDE.md` layout and commands.
- [ ] **Step 5: Run:** `bash -n deploy/check-vercel.sh`, `pnpm lint`, `pnpm check:synthetic` → PASS. **Commit:** `git add vercel.json deploy/check-vercel.sh docs/runbooks/RB-DEMO.md design.md README.md CLAUDE.md && git commit -m "docs(deploy): Vercel config, live check and RB-DEMO (FR-17, SEC-33)"` — first run `git diff --cached CLAUDE.md` and make sure no `Claude Swarm`/`claude-swarm` text is staged.

---

## Stage 2 — Testers (after P1 and P2 report done; run in parallel)

### Task 8 (T1): Server validation

**Files:** Create `apps/server/test/demo-stream.property.test.ts`; may add cases to `apps/server/test/demo.test.ts` and `demo-seed.test.ts`.
- [ ] **Property test (fast-check, NFR-Convergence style):** two `buildApp` instances on one database, both with `streamPollMs: 50`; a stream open on each. Generate random sequences of `{ via: 'a' | 'b', count: 1..3 }` appends and random stream reconnects (abort and reopen with `Last-Event-ID`). Property: after the sequence settles, each stream has received every `serverSeq` from 1 to the head exactly once, in increasing order. Use the existing fast-check setup (grep `fc.assert` in `packages/shared/test` for the project's run counts and seed handling).
- [ ] **Validity checks:** every blocked route really is blocked for an admin in demo mode and not blocked for an admin outside it; `POST /api/v1/admin/staff` (adding staff) still works in demo mode; the demo sign-in shares the enrolment counter (11th combined request in an hour → 429); `resetDemo` refuses a ward name without "Demo"; cron routes need the exact secret (prefix or extra whitespace → 401).
- [ ] Run the whole server suite 3 times (`pnpm --filter @wdb/server test`); report any flake with the seed. Commit with IDs (FR-17, SEC-33, NFR-Convergence). Report findings to the orchestrator; do not change production code — send bugs to P1 through the orchestrator.

### Task 9 (T2): Tablet and browser validation

**Files:** Create `apps/web/e2e/demo.spec.ts`; may extend `apps/web/e2e/support.ts` only by adding a demo-server start helper (do not change existing helpers' behaviour).
- [ ] **Demo E2E** on Chromium, Firefox and WebKit: start the server with `WDB_DEMO=1`, `WDB_WARD_NAME='Demo Ward'`, `CRON_SECRET`, and run the reset once (the harness can call `resetDemo` directly with the owner URL). Cases: (1) "Try as nurse/charge nurse/admin" each lands on the board with that role's rail; (2) tablet A taps Go offline, admits into an empty bed, sees "Not sent"; tablet B does not see it; A goes back online; both show it confirmed; (3) admin opens the staff list and tries to disable a staff member → "Not available in the demo"; (4) the demo line is visible on every screen; (5) axe (A11Y-01) finds no serious or critical issue on the demo sign-in screen and the board with the switch on.
- [ ] Run `pnpm e2e` in full (all browsers) once and the demo spec with `--repeat-each=3`; report flakes. Run `pnpm --filter @wdb/web test`. Commit with IDs. Report bugs to P2 through the orchestrator.

---

## Stage 3 — Reviewers (after both testers report; 5 in parallel, read-only)

Each reviewer reads the spec, this plan and `git diff origin/main...HEAD`, and reports findings to the orchestrator as a list: file:line, severity (blocker / should-fix / nit), the concrete failure, the fix. No edits.

- **R1 Correctness:** logic, error paths, edge cases in `app.ts`, `stream.ts`, `demo-seed.ts`, `api/index.ts`; the ward install unchanged when `demo` is unset.
- **R2 Security (SEC-33, SEC-4..8, SEC-22):** demo-only routes really 404 outside demo; no blocked action reachable another way (e.g. `POST /api/v1/recovery/replay`, direct staff edits); cron secret compared in constant time; no secret in repo or logs; headers identical to Caddy's; rate limits and `trustProxy` correct on Vercel.
- **R3 Sync and ordering invariants:** server ordering untouched; no client clock used for ordering; stream poll + bus never sends an entry twice or out of order; planned close resumes from `Last-Event-ID`; the reset cannot run on a non-demo database.
- **R4 Tablet UX and accessibility:** demo line, Try-as buttons and the switch meet NFR-A11y (labels, 48 px targets, focus, `aria-pressed`), copy is plain and matches `copy.en.ts` style; Go offline really stops all traffic (stream, pull, push, branding).
- **R5 Ops, docs and tests:** `vercel.json`, `check-vercel.sh`, RB-DEMO accuracy, design.md/README/CLAUDE.md updated (and no `ao` text committed), every spec section has a test, test quality (no vacuous assertions), requirement IDs in every commit.

---

## Stage 4 — Orchestrator

- [ ] Triage reviewer findings; send blockers and should-fixes to the owning programmer session; re-run the testers' suites after fixes.
- [ ] Final gate: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm check:synthetic`, `pnpm e2e` all pass; Open Code Review per the owner's global rule (`ocr review --audience agent`, or delegate mode if its provider fails).
- [ ] Make sure the `ao` section in `CLAUDE.md` is not committed (`git log -p origin/main..HEAD -- CLAUDE.md` shows only Task 7's project edits).
- [ ] Push `feat/vercel-demo` and open a PR to `main` titled `Recruiter demo on Vercel (FR-17, SEC-33)`, body listing what changed, the checks and what was not verified. No attribution lines. Do not merge; the owner decides.
- [ ] Production deploy only after the owner approves; then the owner (or the orchestrator with approval) runs the first reset and `deploy/check-vercel.sh <url>`; add the README link in a follow-up commit.
