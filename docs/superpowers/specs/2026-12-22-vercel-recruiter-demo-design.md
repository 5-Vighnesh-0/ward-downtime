# Recruiter demo on Vercel

Date: 2026-12-22. Status: approved in a brainstorm, section by section. Requirements: FR-17, SEC-33 (prd.md, security.md).
Replaces the hosting section (§3.3) of `2026-11-18-board-redesign-and-easy-setup-design.md`; the rest of that spec's Part 3 (§3.1, §3.2) still applies unless changed here.

## Why

Recruiters should get a link that just works: no Docker, no certificate, no PIN. The ward install cannot move to the cloud: the board exists for outages, so real wards keep a ward-local server (prd.md §6 Deploy, isolated LAN). Vercel therefore runs a **second, full copy** of the app as the demo. The ward install is unchanged.

## Locked decisions this does not touch

Event log, server ordering (Postgres row lock), one patient per bed, human conflict resolution, no CRDT, no last-write-wins, ordering never from client clocks. The ward install keeps Docker, Caddy, step-ca, backups and in-memory live updates.

## 1. Layout on Vercel

- **One Vercel project, one domain.** `/` serves the built tablet app (`apps/web`) from Vercel's CDN. `/api/*` goes to one Vercel Function running the existing Fastify app (`buildApp`) through a new small entry file. `main.ts` stays for the ward install. Same origin, so the `SameSite=Strict` cookie, the `X-WDB-Request` header and the Origin check work unchanged.
- **Database: Neon Postgres** through Vercel's Neon integration, same region as the function. Two roles as today: the owner runs migrations and the reset; `wdb_app` serves requests. The function uses Neon's pooled connection string; migrations use the direct one. Migrations run in the Vercel build step, so a deploy never goes live on an old schema.
- **Headers:** the CSP, HSTS, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, COOP and cache rules that Caddy sends today move into `vercel.json`. TLS is Vercel's.
- **Settings (Vercel environment variables, never in the repo):** `WDB_DEMO=1`, `WDB_WARD_NAME` (starts with "Demo"), `WDB_ORIGIN` (the Vercel address), `DATABASE_URL` (app role, pooled), `DATABASE_OWNER_URL` (owner, direct), `CRON_SECRET`, `WDB_STREAM_POLL_MS`.
  Changed when built: Neon sets `DATABASE_URL` (owner, pooled) and `DATABASE_URL_UNPOOLED` (owner, direct), and the server swaps in `wdb_app` with `WDB_APP_PASSWORD`; there is no `DATABASE_OWNER_URL`. The current list is in `docs/runbooks/RB-DEMO.md`.
- **Open point, settled first:** how Vercel bundles a Fastify app inside this pnpm workspace (entry location, TypeScript handling, `@wdb/shared` resolution). The first plan task is a test deploy; the entry file adapts to what it shows.

## 2. Demo mode (`WDB_DEMO=1`)

### Server
- `POST /api/v1/demo/signin {role: "nurse" | "charge" | "admin"}` signs the calling enrolled tablet in as that role's demo staff member, no PIN. 404 when demo mode is off. Shares the enrolment rate limit. Audited like a sign-in.
- New tablets are approved on enrolment; the audit row records it.
- Branding is fixed: hospital "Demo General Hospital" and a plain logo drawn for this project (synthetic, not resembling any real hospital). `GET /api/v1/branding` adds `demo: true`.
- **Blocked in demo mode** with error code `DEMO_BLOCKED` ("Not available in the demo"): revoke tablet, disable staff or change role, PIN reset, branding and logo changes, recovery queue import, recovery end. Everything else works, including conflicts and their resolution.
- **Safeguards (SEC-33):** a warning in the log at start-up; refuse to start unless `WDB_WARD_NAME` starts with "Demo"; demo staff exist only in the demo seed.

### Tablet app (when branding says `demo: true`)
- The sign-in screen shows **Try as nurse**, **Try as charge nurse**, **Try as admin**.
- An always-visible line: "Demo · synthetic data · resets every night".
- A **Go offline** switch: the tablet stops all requests to the server until switched back. Changes queue as "Not sent", then sync.
- Free text typed by visitors is public until the nightly reset. The identifier check still applies; no moderation (accepted risk in security.md §5).

## 3. Live updates and serverless changes

- **Live updates across server copies.** The stream (`stream.ts`) already reads entries from Postgres; the in-memory `bus` only says when to look. A new option `pollMs` adds a timer that runs the same `flush` (entries after the last one sent) every `pollMs`. The Vercel entry sets it from `WDB_STREAM_POLL_MS` (default 2000). The bus stays, for instant delivery on the same copy. The ward install does not set it and behaves as today. Load: one indexed query per open tablet per interval.
- **Function time limit.** A new option makes the server close each stream itself shortly before the function's maximum duration. The tablet reconnects and resumes from `Last-Event-ID`. The plan checks that the tablet treats this clean close as "reconnect now" and not as a failure (today three failures in 60 s switch it to polling).
- **Scheduled jobs** (Vercel Cron), both 404 outside demo mode and both requiring `Authorization: Bearer <CRON_SECRET>`:
  - **Nightly reset:** empty the tables, run migrations, load the demo seed (the same seed code as `pnpm seed`, with the demo hospital).
  - **Chain check:** daily, plus once when a server copy starts. Hourly jobs need Vercel Pro; on the free plan the check is daily.
- **Backups:** off on Vercel; the data is thrown away nightly.
- **Request limits** stay in memory per server copy (code comment: `shortcut:`). Keyed on the client IP from Vercel's forwarded headers; the test deploy confirms which header and the `proxyHops` value.
- **Branding ETag:** `GET /api/v1/branding` returns an `ETag`; `If-None-Match` gets 304. Closes the open item in the November spec.

## 4. Testing

- **Server (Vitest, real Postgres):** demo routes 404 when off; one-tap sign-in per role and its shared rate limit; auto-approval only in demo mode, audited; every blocked action returns `DEMO_BLOCKED` in demo mode and works outside it; start-up refusal without a "Demo" ward name; scheduled jobs refuse a missing or wrong secret, the reset empties and reseeds, the chain check raises CHAIN_BREAK on a broken chain; branding ETag 304 and a new ETag after a change.
- **Across server copies:** two `buildApp` instances on one database. A change through instance A reaches a stream on instance B within `pollMs`; the self-close resumes from the last entry with nothing lost or repeated.
- **Property test (fast-check):** random interleavings of appends through two instances and random reconnects; every stream receives every entry exactly once, in server order.
- **Tablet:** Go offline stops every request and changes queue as "Not sent"; the demo line and the Try-as buttons appear only with `demo: true`.
- **Browser (Playwright, demo-mode run on Chromium, Firefox, WebKit):** one-tap sign-in per role; Go offline, admit, "Not sent", back online, visible on a second tablet; a blocked action shows its message; axe and keyboard checks on the demo screens.
- **Live check:** `deploy/check-vercel.sh <url>` checks headers, HTTPS redirect, the demo line, `demo: true`, and the API refusing requests without a session. Run after the first deploy.
- **CI:** new tests join the existing jobs. CI does not deploy; Vercel's Git integration can build previews if the user connects the repo.

## 5. Docs and rollout

- **Done with this spec:** prd.md (FR-17, non-goal reworded) and security.md (SEC-33, residual risks), approved by the owner on 2026-12-22.
- **With the code:** design.md §5 (routes), §5.6 (stream `pollMs` and self-close), §9 (demo mode), §11 (Vercel as a second deployment); new `docs/runbooks/RB-DEMO.md` (accounts and the Neon integration, settings, first deploy, `check-vercel.sh`, rotating `CRON_SECRET`, taking the demo down); README demo link once live.
- **Rollout:** (1) test deploy once the owner's Vercel account exists; (2) build on `feat/vercel-demo` with the team split: 2 programmers, then 2 testers, then 5 reviewers in parallel; (3) pull request with FR-17 and SEC-33, CI green; (4) production deploy on the owner's approval, `check-vercel.sh`, README link.
- **Owner's steps:** create the Vercel and Neon accounts and connect them; approve the first deploy. Cost: free plans are expected to be enough for a portfolio demo; NOT VERIFIED until the accounts exist (compute hours and function limits per plan).

## Out of scope

Part 2 (guided tablet setup), multi-ward or per-visitor wards, moderation of visitor text, backups for the demo, changes to the ward install.
