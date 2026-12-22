// Runs the Vercel function (apps/server/src/vercel.ts) behind a plain HTTP server for the demo E2E (FR-17, SEC-33):
// main.ts never turns demo mode on. Started by startDemo in support.ts, which sets its environment.
import { createServer } from 'node:http';
import handler from '@wdb/server/src/vercel.ts';

const port = Number(process.env.PORT);
createServer((req, res) => void handler(req, res)).listen(port, '127.0.0.1', () => console.log(`demo server listening on ${port}`));
