// Vercel Function for the recruiter demo (FR-17, SEC-33); the ward install uses main.ts instead.
// `build:vercel` bundles this file into dist/vercel.js, which api/index.js re-exports: Vercel cannot run the .ts imports.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { buildApp } from './app.ts';
import { createDb } from './db.ts';
import { resetDemo } from './demo-seed.ts';

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is required`);
  return v;
};

/** Neon's DATABASE_URL is the owner role. Requests must never run as the owner, so swap in the app role. */
export function appRoleUrl(ownerUrl: string, password: string): string {
  const url = new URL(ownerUrl);
  url.username = 'wdb_app';
  url.password = encodeURIComponent(password); // the setter leaves "%" alone, which pg would then decode
  return url.href;
}

const ward = env('WDB_WARD_NAME');
const ownerUrl = env('DATABASE_URL_UNPOOLED'); // direct connection; only the reset opens it
const { db, pool } = createDb(appRoleUrl(env('DATABASE_URL'), env('WDB_APP_PASSWORD')));

const app = buildApp(db, {
  origin: env('WDB_ORIGIN'),
  ward,
  demo: env('WDB_DEMO') === '1',
  // Previews share the production database, so only production has the reset and its migrations (404 elsewhere).
  ...(process.env.VERCEL_ENV === 'production' ? { cronSecret: env('CRON_SECRET') } : {}),
  onDemoReset: async () => {
    const owner = createDb(ownerUrl);
    try {
      await resetDemo(owner.pool, owner.db, ward);
    } finally {
      await owner.pool.end();
    }
  },
  streamPollMs: Number(process.env.WDB_STREAM_POLL_MS) || 2000,
  streamMaxMs: 285_000, // 15 s under maxDuration in api/index.js and vercel.json
  proxyHops: 1, // Vercel's proxy: confirmed on a test deploy
  log: { level: process.env.LOG_LEVEL || 'info' },
});
// shortcut: request limits are counted in memory per server copy, so a client spread across copies gets a few times
// the limit; fine for a synthetic-data demo (security.md §5), move them to Postgres if abused.

// Neon closes idle connections when it suspends; without a listener that error would end the process.
pool.on('error', (e) => app.log.warn({ event: 'db_idle_error', error: e.message }));

// SEC-10: check the chain once per server copy, before its first answer (a function stops running between requests).
const ready = app.ready().then(() => app.checkChain().catch((e: unknown) => app.log.error({ event: 'chain_verify', error: String(e) })));

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await ready;
  app.server.emit('request', req, res);
}
