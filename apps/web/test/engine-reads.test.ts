// Engine reads for the board overview: server order decides, server times are display only (FR-1, SEC-12).
import { expect, it } from 'vitest';
import type { AnyEvent } from '@wdb/shared';
import { openDb } from '../src/sync/db.ts';
import { enroll } from '../src/sync/device.ts';
import { SyncEngine } from '../src/sync/engine.ts';

it('recentEntries follows serverSeq, not time; serverTimes returns only entries it has', async () => {
  const db = openDb('wdb-test-reads');
  const net = { baseUrl: '', now: () => Date.now(), fetch: async () => Response.json({ status: 'pending' }) };
  await enroll(db, net, 'Tablet 1');
  const engine = await SyncEngine.open(db, net);
  const times = ['2026-12-22T11:00:00.000Z', '2026-12-22T10:00:00.000Z', '2026-12-22T09:00:00.000Z']; // newest seq has the oldest time
  await db.events.bulkPut(
    times.map((serverTime, i) => ({
      serverSeq: i + 1,
      serverTime,
      prevHash: '',
      hash: '',
      event: { eventId: `e${i + 1}`, type: 'HANDOFF_NOTE_ADDED', payload: { bedId: 'B01', text: 'x' } } as unknown as AnyEvent,
    })),
  );
  expect((await engine.recentEntries(2)).map((e) => e.serverSeq)).toEqual([3, 2]);
  expect(await engine.serverTimes([2, 9, 2, 0])).toEqual({ 2: times[1] });
  expect(await engine.serverTimes([])).toEqual({});
  engine.stop();
});
