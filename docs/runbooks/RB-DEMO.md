# RB-DEMO: the recruiter demo on Vercel (FR-17, SEC-33)

A public copy of the app with synthetic data. It is not a ward server: never put real patient data in it, and never
point it at a ward's database. How it differs from the ward install: design.md §9.11 and §11.5.

## What visitors get

- The app enrolls their browser by itself as "Demo tablet". There is no approval step.
- They sign in with one tap: Try as nurse, Try as charge nurse or Try as admin.
- There is no lock screen. The idle timeout and a reload go back to the Try-as buttons.
- A reload also turns Go offline off, and changes still "Not sent" may then be sent.
- Actions that could lock others out say "Not available in the demo" (SEC-33). That includes the ward settings (beds and
  idle lock).
- Once the log holds 20,000 entries, new changes are refused (`DEMO_FULL`) until the reset. To free it sooner, load the
  demo data by hand.
- Three alerts never show: `DEVICE_LAGGING`, `BACKUP_STALE` and `CLOCK_SKEW`. Visitors' tablets come and go, their
  clocks may be wrong, and there are no backups.
- Everything typed is visible to other visitors until the nightly reset. The reset also discards changes still "Not sent".

## Set up (owner)

1. Merge the demo code to `main` first: Vercel builds production from that branch.
2. Create a Vercel account and import this repository. Root directory: the repository root. `vercel.json` sets the
   build, the function, the headers and the scheduled jobs. Importing starts a first build. **It is expected to
   fail**: the database and the settings do not exist yet.
3. Add the Neon integration to the project: one database, in the same region as the function (`iad1` at the test
   deploy). It sets `DATABASE_URL` and `DATABASE_URL_UNPOOLED`. Do not rename or override them.
   Neon creates Postgres 18 (18.7 at the test deploy); the ward and CI use 16. The server tests also passed on Postgres
   18.6 on 2026-12-22 (commit `aa6a54e`).
4. Add the settings below in Project Settings, Environment Variables. Never commit them.
5. Leave Vercel's system environment variables setting as it is. The build needs those variables to know it is a
   production build; without them it skips the migrations and the `wdb_app` password, and the scheduled jobs answer 404.
   On the first production deploy (2026-12-22) the build log showed `wdb_app password set` and `migrations applied` with
   no system-variable setting changed. That Vercel exposes them by default is NOT VERIFIED in its docs. If either line is
   missing after step 6, look for that option in the project settings, turn it on and redeploy.
6. Under Deployments, open the failed production deployment and choose **Redeploy**. Only a production build runs the
   migrations and sets the `wdb_app` password; until one succeeds, no deployment can reach the database. The build log
   must say `wdb_app password set` and `migrations applied`.
7. Load the demo data once (next section), then run the live check.

| Setting | Set by | Value |
|---|---|---|
| `DATABASE_URL` | Neon | Owner role, pooled. The server swaps in `wdb_app` and `WDB_APP_PASSWORD` to serve requests |
| `DATABASE_URL_UNPOOLED` | Neon | Owner role, direct. For migrations and the reset |
| `WDB_APP_PASSWORD` | you | `<WDB_APP_PASSWORD>`: a long random value, e.g. `openssl rand -hex 32` |
| `WDB_DEMO` | you | `1` |
| `WDB_WARD_NAME` | you | Must start with "Demo", e.g. `Demo Ward`. The server refuses to start otherwise |
| `WDB_ORIGIN` | you | The address visitors use, `https://<demo host>`, with no slash at the end |
| `CRON_SECRET` | you | `<CRON_SECRET>`: a random value of at least 16 characters, e.g. `openssl rand -hex 32` |
| `WDB_STREAM_POLL_MS` | optional | How often live streams look for changes made on another server copy. Default 2000 |
| `LOG_LEVEL` | optional | Default `info` |

A changed setting only takes effect after a new deploy.

## Load the demo data (first deploy, or any time)

This **empties the database** and loads the demo ward again. The command asks for the secret, so it stays out of the
shell history and the process list:

```bash
read -rs CRON_SECRET
printf 'Authorization: Bearer %s' "$CRON_SECRET" | curl -sS --fail-with-body -H @- https://<demo host>/api/v1/cron/reset
unset CRON_SECRET
```

Until this has run once, the Try-as buttons fail (`DEMO_NOT_SEEDED`). It refuses a database that is neither empty nor
already the demo; if that happens, check which database the project is connected to.

## Check the live copy

```bash
deploy/check-vercel.sh https://<demo host>
```

Use the production address; on a preview the scheduled-job checks fail. It checks the security headers, the HTTPS
redirect, demo mode, and that the API and the scheduled jobs refuse strangers. Every line must say `ok`. Then open the
address, tap Try as nurse, tap Go offline, admit a patient, and go back online: "Not sent" must clear.

## Scheduled jobs

Times are UTC. On Vercel's Hobby plan a job runs once a day, at any time within its hour, so the two jobs are in
different hours: the chain check must not run during the reset. They run on the production deployment only.

| Job | When | If it fails |
|---|---|---|
| `/api/v1/cron/reset` | 03:00 | Yesterday's data stays. Read the log in Vercel, then load the demo data by hand |
| `/api/v1/cron/verify-chain` | 04:00 | `CHAIN_BREAK` shows to charge nurse and admin. Load the demo data by hand; that clears it |

Vercel shows a chain check that found a problem as a success (200): the reply says `ok: false`, and the log has a
`chain_verify` error.

## Previews share the production database

- Only production builds run migrations and set the `wdb_app` password. A preview uses the database as it is, so a
  preview of a branch with a schema change may fail.
- Use the same `WDB_APP_PASSWORD` for Preview and Production, or previews cannot connect.
- What visitors do on a preview changes the live demo's data.
- The scheduled-job addresses answer 404 on a preview. Load the demo data, and run `check-vercel.sh`, on the production
  address only.
- `WDB_ORIGIN` must match the address in use. On a preview address with production's `WDB_ORIGIN`, sign-in and changes
  are refused.
- Keep Deployment Protection on Standard Protection: previews need a Vercel login, the production domain stays public.

## Rotate a secret

- `CRON_SECRET`: change it in Vercel, then redeploy. Vercel and the server both use the new value from that deploy on.
  Check that the next scheduled run answers 200.
- `WDB_APP_PASSWORD`: change it for Preview and Production, then redeploy production at once. The live copy cannot open
  new database connections from the moment the build sets the new password until the new deploy is live. Previews built
  before the change stop working; redeploy the ones you need.

## Take the demo down

1. Delete the Vercel project. This stops the site and the scheduled jobs.
2. Delete the Neon database, in Neon or through the integration.
3. Remove the demo link from README.md.

## Limits and costs

- The function may run for 300 seconds, the most the Hobby plan allows. The server closes live streams before that and
  the app reconnects.
- Enrollment and one-tap sign-in share 60 requests an hour per network address. Request limits count per server copy,
  so they are looser than on a ward (design.md §5.7).
- Costs, and whether the free Vercel and Neon plans are enough: NOT VERIFIED.

Sources, read 2026-12-22: [cron limits](https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing),
[cron secret](https://vercel.com/docs/schedules/cron-jobs/manage-cron-jobs),
[function duration](https://vercel.com/docs/functions/configuring-functions/duration),
[`vercel.json`](https://vercel.com/docs/project-configuration/vercel-json),
[deployment protection](https://vercel.com/docs/deployment-protection).
