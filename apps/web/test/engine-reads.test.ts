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

it('recentEntries leaves out changes that did nothing (invalid, noop) before it applies the limit; held ones stay', async () => {
  const db = openDb('wdb-test-reads-outcomes');
  const net = { baseUrl: '', now: () => Date.now(), fetch: async () => Response.json({ status: 'pending' }) };
  await enroll(db, net, 'Tablet 1');
  const admit = (patientId: string, bedId: string) => ['ADMIT', { patientId, label: 'Rowan Ashby', bedId }] as const;
  const log = [
    ['WARD_CONFIGURED', { beds: [{ bedId: 'B01', label: 'Bed 1' }, { bedId: 'B02', label: 'Bed 2' }] }],
    admit('T-K3P-0001', 'B01'),
    admit('T-K3P-0002', 'B01'), // held: same bed
    admit('T-K3P-0003', 'B02'),
    ['TRANSFER', { patientId: 'T-K3P-0003', fromBedId: 'B02', toBedId: 'B99' }], // invalid: no such bed
    ['TRANSFER', { patientId: 'T-K3P-0003', fromBedId: 'B02', toBedId: 'B02' }], // noop: same bed
    ['DISCHARGE', { patientId: 'T-K3P-0009', bedId: 'B02' }], // noop: not placed
  ] as const;
  await db.events.bulkPut(
    log.map(([type, payload], i) => ({
      serverSeq: i + 1,
      serverTime: '2026-12-22T11:00:00.000Z',
      prevHash: '',
      hash: '',
      event: { eventId: `e${i + 1}`, type, payload, basedOn: 0 } as unknown as AnyEvent,
    })),
  );
  const engine = await SyncEngine.open(db, net); // replays the log, so every entry has an outcome
  expect(engine.state.confirmed.outcomes).toMatchObject({ e3: { kind: 'held' }, e5: { kind: 'invalid' }, e6: { kind: 'noop' }, e7: { kind: 'noop' } });
  expect((await engine.recentEntries(3)).map((e) => e.serverSeq)).toEqual([4, 3, 2]);
  engine.stop();
});
