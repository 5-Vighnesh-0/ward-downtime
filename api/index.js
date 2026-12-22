// Vercel serves functions from /api. The server itself is apps/server/src/vercel.ts, built by `pnpm vercel-build`.
export { default } from '../apps/server/dist/vercel.js';
export const config = { maxDuration: 300 };
