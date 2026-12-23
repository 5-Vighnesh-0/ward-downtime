// Bed card states and accessible names (design.md §10.4, FR-10).
import { describe, expect, it } from 'vitest';
import { emptyBoard, replay, type AnyEvent, type Board } from '@wdb/shared';
import type { OutboxState } from '../src/sync/db.ts';
import {
  activityLine, cardName, cardState, FILTERS, groupByBay, initials, lateTaskBeds, matches, notesFor, occupancy, recentActivity, relativeAge, shortName,
  taskSummary, timeInBedMs, type CardState,
} from '../src/ui/bedState.ts';

let n = 0;
const ev = (type: AnyEvent['type'], payload: object, basedOn = 0): AnyEvent =>
  ({ v: 1, eventId: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, type, deviceId: '00000000-0000-4000-8000-00000000000a', deviceSeq: n, staffId: 'S-0001', basedOn, hlc: '1762852443120.0.K3P', clientTime: '2026-11-11T09:14:03.120Z', payload, sig: 'A'.repeat(86) }) as AnyEvent;
const log = (...es: AnyEvent[]) => replay(es.map((event, i) => ({ serverSeq: i + 1, event })));

const ward = ev('WARD_CONFIGURED', { beds: [{ bedId: 'B01', label: 'Bed 1' }, { bedId: 'B02', label: 'Bed 2' }] });
const admitA = ev('ADMIT', { patientId: 'T-K3P-0001', label: 'Rowan Ashby', bedId: 'B01' });

describe('cardState', () => {
  it('empty, confirmed and pending occupancy', () => {
    const confirmed = log(ward);
    const view = log(ward, admitA);
    expect(cardState('B02', view, confirmed)).toEqual({ kind: 'empty' });
    expect(cardState('B01', view, confirmed)).toEqual({ kind: 'occupied', patientId: 'T-K3P-0001', label: 'Rowan Ashby', pending: true });
    expect(cardState('B01', view, view)).toEqual({ kind: 'occupied', patientId: 'T-K3P-0001', label: 'Rowan Ashby', pending: false });
  });

  it('a pending rename, discharge or move shows as pending', () => {
    const confirmed = log(ward, admitA);
    const renamed = log(ward, admitA, ev('RENAME', { patientId: 'T-K3P-0001', label: 'Rowan A' }));
    expect(cardState('B01', renamed, confirmed)).toMatchObject({ kind: 'occupied', label: 'Rowan A', pending: true });
    const out = log(ward, admitA, ev('TRANSFER', { patientId: 'T-K3P-0001', fromBedId: 'B01', toBedId: 'B02' }));
    expect(cardState('B01', out, confirmed)).toEqual({ kind: 'pendingOut', patientId: 'T-K3P-0001', label: 'Rowan Ashby' });
    expect(cardState('B02', out, confirmed)).toMatchObject({ kind: 'occupied', pending: true });
  });

  it('conflict counts the candidates', () => {
    const b = log(ward, admitA, ev('ADMIT', { patientId: 'T-M7Q-0001', label: 'Mira Holt', bedId: 'B01' }));
    expect(cardState('B01', b, b)).toEqual({ kind: 'conflict', count: 2 });
  });
});

describe('cardName', () => {
  it('says the status in words, never by colour alone', () => {
    expect(cardName('Bed 4', { kind: 'empty' })).toBe('Bed 4, empty, ready');
    expect(cardName('Bed 4', { kind: 'occupied', patientId: 'T-K3P-0001', label: 'Rowan Ashby', pending: false })).toBe('Bed 4, Rowan Ashby, confirmed');
    expect(cardName('Bed 4', { kind: 'occupied', patientId: 'T-K3P-0001', label: 'Rowan Ashby', pending: true })).toBe('Bed 4, Rowan Ashby, not sent, not yet confirmed by ward server');
    expect(cardName('Bed 4', { kind: 'conflict', count: 2 })).toBe('Bed 4, conflict: 2 patients, charge nurse must choose');
    expect(cardName('Bed 4', { kind: 'pendingOut', patientId: 'T-K3P-0001', label: 'Rowan Ashby' })).toBe('Bed 4, Rowan Ashby, not sent: move or discharge');
  });

  it('adds open and late tasks right after the main words, as the card shows them', () => {
    const t = { open: 2, overdue: 1 };
    expect(cardName('Bed 4', { kind: 'empty' }, t)).toBe('Bed 4, empty, 2 tasks, 1 late, ready');
    expect(cardName('Bed 4', { kind: 'occupied', patientId: 'T-K3P-0001', label: 'Rowan Ashby', pending: true }, { open: 1, overdue: 0 })).toBe(
      'Bed 4, Rowan Ashby, 1 task, not sent, not yet confirmed by ward server',
    );
    expect(cardName('Bed 4', { kind: 'conflict', count: 2 }, t)).toBe('Bed 4, conflict: 2 patients, 2 tasks, 1 late, charge nurse must choose');
    expect(cardName('Bed 4', { kind: 'empty' }, { open: 0, overdue: 0 })).toBe('Bed 4, empty, ready');
    expect(cardName('Bed 4', { kind: 'occupied', patientId: 'T-K3P-0001', label: 'Rowan Ashby', pending: false }, t, 2)).toBe(
      'Bed 4, Rowan Ashby, 2 tasks, 1 late, 2 notes, confirmed',
    );
    expect(cardName('Bed 4', { kind: 'empty' }, undefined, 1)).toBe('Bed 4, empty, 1 note, ready');
  });
});

describe('cardName time in bed', () => {
  const occupied = { kind: 'occupied', patientId: 'T-K3P-0001', label: 'Rowan Ashby', pending: false } as const;
  it('ends an occupied name with the time in bed', () => {
    expect(cardName('Bed 4', occupied, { open: 1, overdue: 0 }, 1, '3 h')).toBe('Bed 4, Rowan Ashby, 1 task, 1 note, confirmed, in bed 3 h');
    expect(cardName('Bed 4', { ...occupied, pending: true }, undefined, 0, '3 h')).toBe('Bed 4, Rowan Ashby, not sent, not yet confirmed by ward server, in bed 3 h');
  });
  it('ignores it for every other state', () => {
    for (const s of [{ kind: 'empty' }, { kind: 'conflict', count: 2 }, { kind: 'pendingOut', patientId: 'T-K3P-0001', label: 'Rowan Ashby' }] as CardState[]) {
      expect(cardName('Bed 4', s, undefined, 0, '3 h')).toBe(cardName('Bed 4', s));
    }
  });
});

describe('taskSummary (FR-15)', () => {
  it('counts open tasks on the bed, and those past their due time on this clock', () => {
    const now = Date.parse('2026-11-12T12:00:00Z');
    const t1 = ev('TASK_CREATED', { bedId: 'B01', title: 'Clean bed', dueAt: '2026-11-12T11:00:00.000Z' });
    const t2 = ev('TASK_CREATED', { bedId: 'B01', title: 'Call porter', dueAt: '2026-11-12T13:00:00.000Z' });
    const t3 = ev('TASK_CREATED', { bedId: 'B01', title: 'Fetch chair' });
    const t4 = ev('TASK_CREATED', { bedId: 'B02', title: 'Other bed', dueAt: '2026-11-12T11:00:00.000Z' });
    const b = log(ward, t1, t2, t3, t4, ev('TASK_COMPLETED', { taskId: t3.eventId }));
    expect(taskSummary(b, 'B01', now)).toEqual({ open: 2, overdue: 1 });
    expect(taskSummary(b, 'B02', now)).toEqual({ open: 1, overdue: 1 });
    expect(taskSummary(b, 'B02', Date.parse('2026-11-12T10:00:00Z'))).toEqual({ open: 1, overdue: 0 });
  });
});

describe('board filters', () => {
  it('each state shows under All and its own filters only', () => {
    const states: [CardState, string[]][] = [
      [{ kind: 'empty' }, ['All', 'Empty']],
      [{ kind: 'occupied', patientId: 'T-K3P-0001', label: 'Rowan Ashby', pending: false }, ['All']],
      [{ kind: 'occupied', patientId: 'T-K3P-0001', label: 'Rowan Ashby', pending: true }, ['All', 'Pending']],
      [{ kind: 'pendingOut', patientId: 'T-K3P-0001', label: 'Rowan Ashby' }, ['All', 'Pending']],
      [{ kind: 'conflict', count: 2 }, ['All', 'Conflict']],
    ];
    for (const [s, want] of states) expect(FILTERS.filter((f) => matches(f, s))).toEqual(want);
  });
});

describe('notesFor (FR-15)', () => {
  it('shows only notes written for the current occupant, newest first; the next patient starts clean', () => {
    const n1 = ev('HANDOFF_NOTE_ADDED', { bedId: 'B01', text: 'Family visiting at 2' });
    const n2 = ev('HANDOFF_NOTE_ADDED', { bedId: 'B01', text: 'Prefers the window side' });
    const b = log(ward, admitA, n1, n2);
    expect(notesFor(b, 'B01').map((n) => n.text)).toEqual(['Prefers the window side', 'Family visiting at 2']);
    const out = log(ward, admitA, n1, ev('DISCHARGE', { patientId: 'T-K3P-0001', bedId: 'B01' }));
    expect(notesFor(out, 'B01')).toEqual([]);
    const next = log(ward, admitA, n1, ev('DISCHARGE', { patientId: 'T-K3P-0001', bedId: 'B01' }), ev('ADMIT', { patientId: 'T-M7Q-0001', label: 'Mira Holt', bedId: 'B01' }));
    expect(notesFor(next, 'B01')).toEqual([]);
  });
});

describe('groupByBay (spec 2026-11-18 §1.2)', () => {
  const beds = ['B01', 'B02', 'B03', 'B04'].map((id) => ({ id }));
  it('shows one group when no bays are set', () => {
    expect(groupByBay(beds, null)).toEqual([{ name: 'All beds', beds }]);
    expect(groupByBay(beds, [])).toEqual([{ name: 'All beds', beds }]);
  });
  it('groups by bay in bay order, ignores unknown beds, and puts the rest under Other beds', () => {
    const bays = [{ name: 'Bay B', beds: ['B03', 'B99'] }, { name: 'Bay A', beds: ['B02', 'B01'] }];
    expect(groupByBay(beds, bays)).toEqual([
      { name: 'Bay B', beds: [{ id: 'B03' }] },
      { name: 'Bay A', beds: [{ id: 'B02' }, { id: 'B01' }] },
      { name: 'Other beds', beds: [{ id: 'B04' }] },
    ]);
  });
  it('drops bays with no beds left after a filter', () => {
    expect(groupByBay([{ id: 'B03' }], [{ name: 'Bay A', beds: ['B01'] }, { name: 'Bay B', beds: ['B03'] }])).toEqual([{ name: 'Bay B', beds: [{ id: 'B03' }] }]);
  });
});

const board = (): Board => {
  const b = emptyBoard();
  b.beds = {
    B01: { label: 'Bed 1', status: 'occupied', occupant: 'T-K3P-0001', placedBy: 'e1', placedAtSeq: 2 },
    B02: { label: 'Bed 2', status: 'empty' },
    B03: { label: 'Bed 3', status: 'conflict', conflictId: 'C-1' },
    B04: { label: 'Bed 4', status: 'empty' },
  };
  b.patients = { 'T-K3P-0001': { label: 'Maxine Wilkinson', where: { kind: 'bed', bedId: 'B01' } } };
  b.tasks = {
    t1: { bedId: 'B01', title: 'Obs', assignee: null, dueAt: '2026-12-22T09:00:00.000Z', createdBy: 'S-0001', status: 'open', doneBy: null },
    t2: { bedId: 'B01', title: 'Bloods', assignee: null, dueAt: null, createdBy: 'S-0001', status: 'open', doneBy: null },
  };
  return b;
};

describe('occupancy', () => {
  it('counts conflicts as occupied and rounds the percentage', () => {
    expect(occupancy(board())).toEqual({ occupied: 2, total: 4, free: 2, percent: 50 });
    expect(occupancy(emptyBoard())).toEqual({ occupied: 0, total: 0, free: 0, percent: 0 });
  });
  it('counts a bed as full until its move or discharge is confirmed', () => {
    const confirmed = log(ward, admitA);
    const discharged = log(ward, admitA, ev('DISCHARGE', { patientId: 'T-K3P-0001', bedId: 'B01' }));
    const moved = log(ward, admitA, ev('TRANSFER', { patientId: 'T-K3P-0001', fromBedId: 'B01', toBedId: 'B02' }));
    expect(occupancy(discharged, confirmed)).toEqual({ occupied: 1, total: 2, free: 1, percent: 50 });
    expect(occupancy(discharged)).toEqual({ occupied: 0, total: 2, free: 2, percent: 0 });
    expect(occupancy(moved, confirmed)).toEqual({ occupied: 2, total: 2, free: 0, percent: 100 });
  });
  it('shows 100% only when every bed is full, and frees a bed once its discharge is confirmed', () => {
    const full = log(ward, admitA, ev('ADMIT', { patientId: 'T-M7Q-0001', label: 'Mira Holt', bedId: 'B02' }));
    expect(occupancy(full)).toEqual({ occupied: 2, total: 2, free: 0, percent: 100 });
    const discharged = log(ward, admitA, ev('DISCHARGE', { patientId: 'T-K3P-0001', bedId: 'B01' }));
    expect(occupancy(discharged, discharged)).toEqual({ occupied: 0, total: 2, free: 2, percent: 0 });
  });
});

describe('lateTaskBeds', () => {
  it('lists beds with an open task past its due time', () => {
    expect([...lateTaskBeds(board(), Date.parse('2026-12-22T10:00:00Z'))]).toEqual(['B01']);
    expect(lateTaskBeds(board(), Date.parse('2026-12-22T08:00:00Z')).size).toBe(0);
  });
});

describe('initials and shortName', () => {
  it('takes the first letters of the first two words', () => {
    expect(initials('Maxine Wilkinson')).toBe('MW');
    expect(initials('rowan')).toBe('R');
    expect(initials('Ana María López')).toBe('AM');
    expect(shortName('Maxine Wilkinson')).toBe('Maxine W.');
    expect(shortName('Rowan')).toBe('Rowan');
  });
});

describe('relativeAge and timeInBedMs', () => {
  it('formats display-only ages', () => {
    expect(relativeAge(20_000)).toBe('just now');
    expect(relativeAge(25 * 60_000)).toBe('25 min');
    expect(relativeAge(3 * 3_600_000 + 10 * 60_000)).toBe('3 h');
    expect(relativeAge(2 * 86_400_000)).toBe('2 d');
  });
  it('uses server time corrected by the clock offset, and null when not confirmed', () => {
    const now = Date.parse('2026-12-22T12:00:00Z');
    expect(timeInBedMs('2026-12-22T09:00:00.000Z', now, null)).toBe(3 * 3_600_000);
    expect(timeInBedMs('2026-12-22T09:00:00.000Z', now, 60_000)).toBe(3 * 3_600_000 + 60_000); // tablet 1 min behind the server
    expect(timeInBedMs(null, now, null)).toBeNull();
    expect(timeInBedMs('2026-12-22T13:00:00.000Z', now, null)).toBe(0); // never negative
    expect(timeInBedMs('2026-12-22T09:00:00.000Z', now, -7 * 86_400_000)).toBe(0); // tablet a week ahead of the server
  });
});

describe('activityLine', () => {
  const ev = (type: string, payload: object) => ({ type, payload, staffId: 'S-0903' }) as unknown as AnyEvent;
  it('describes each change in plain words', () => {
    const v = board();
    expect(activityLine(ev('ADMIT', { patientId: 'T-K3P-0001', label: 'Maxine Wilkinson', bedId: 'B01' }), v)).toEqual({ bed: 'Bed 1', text: 'Maxine W. admitted' });
    expect(activityLine(ev('TRANSFER', { patientId: 'T-K3P-0001', fromBedId: 'B02', toBedId: 'B01' }), v)).toEqual({ bed: 'Bed 1', text: 'Maxine W. moved from Bed 2' });
    expect(activityLine(ev('DISCHARGE', { patientId: 'T-K3P-0001', bedId: 'B01' }), v)).toEqual({ bed: 'Bed 1', text: 'Maxine W. discharged' });
    expect(activityLine(ev('RENAME', { patientId: 'T-K3P-0001', label: 'Maxine Wilkinson' }), v)).toEqual({ bed: 'Bed 1', text: 'renamed to Maxine W.' });
    expect(activityLine(ev('TASK_CREATED', { bedId: 'B01', title: 'Obs' }), v)).toEqual({ bed: 'Bed 1', text: 'task added' });
    expect(activityLine(ev('TASK_COMPLETED', { taskId: 't1' }), v)).toEqual({ bed: 'Bed 1', text: 'task done' });
    expect(activityLine(ev('HANDOFF_NOTE_ADDED', { bedId: 'B01', text: 'x' }), v)).toEqual({ bed: 'Bed 1', text: 'note added' });
    expect(activityLine(ev('RESOLVE_CONFLICT', { conflictId: 'C-1', keep: 'NONE', candidatesSeen: [] }), v)).toEqual({ bed: null, text: 'conflict resolved' });
    expect(activityLine(ev('WARD_CONFIGURED', { beds: [] }), v)).toEqual({ bed: null, text: 'ward beds set up' });
  });
  it('shows the ID of a bed this tablet does not know', () => {
    const v = board();
    expect(activityLine(ev('HANDOFF_NOTE_ADDED', { bedId: 'B99', text: 'x' }), v)).toEqual({ bed: 'B99', text: 'note added' });
    expect(activityLine(ev('TRANSFER', { patientId: 'T-K3P-0001', fromBedId: 'B98', toBedId: 'B99' }), v)).toEqual({ bed: 'B99', text: 'Maxine W. moved from B98' });
  });
});

describe('recentActivity', () => {
  const ev = (type: string, payload: object, staffId = 'S-0903') => ({ type, payload, staffId }) as unknown as AnyEvent;
  it('leaves out acked and refused items; puts unsent changes first, then confirmed ones by descending serverSeq, never by time', () => {
    const v = board();
    const now = Date.parse('2026-12-22T12:00:00Z');
    const confirmed = [
      { serverSeq: 7, serverTime: '2026-12-22T09:00:00.000Z', prevHash: '', hash: '', event: ev('TASK_CREATED', { bedId: 'B01', title: 'Obs' }) },
      { serverSeq: 6, serverTime: '2026-12-22T11:50:00.000Z', prevHash: '', hash: '', event: ev('HANDOFF_NOTE_ADDED', { bedId: 'B01', text: 'x' }) },
    ];
    const unsent = [
      { deviceSeq: 1, eventId: 'a', state: 'queued', event: ev('DISCHARGE', { patientId: 'T-K3P-0001', bedId: 'B01' }, 'S-0001') },
      { deviceSeq: 2, eventId: 'b', state: 'acked', event: ev('TASK_CREATED', { bedId: 'B01', title: 'x' }) },
      { deviceSeq: 3, eventId: 'c', state: 'refused', event: ev('RESOLVE_CONFLICT', { conflictId: 'C-1', keep: 'NONE', candidatesSeen: [] }) },
    ] as const;
    const out = recentActivity([...unsent], confirmed, v, now, null, 3);
    expect(out.map((a) => [a.text, a.when])).toEqual([['Maxine W. discharged', 'Not sent'], ['task added', '3 h'], ['note added', '10 min']]);
    expect(out[0]?.staffId).toBe('S-0001');
  });
  const entry = (serverSeq: number, serverTime: string) => ({ serverSeq, serverTime, prevHash: '', hash: '', event: ev('HANDOFF_NOTE_ADDED', { bedId: 'B01', text: 'x' }) });
  const item = (deviceSeq: number, state: OutboxState) => ({ deviceSeq, eventId: `o${deviceSeq}`, state, event: ev('TASK_CREATED', { bedId: 'B01', title: 'Obs' }) });
  const now = Date.parse('2026-12-22T12:00:00Z');
  const keys = (...a: Parameters<typeof recentActivity>) => recentActivity(...a).map((x) => x.key);
  it('sorts confirmed changes by serverSeq whatever order and times they arrive with', () => {
    const rows = [entry(5, '2026-12-22T11:59:00.000Z'), entry(7, '2026-12-22T08:00:00.000Z'), entry(6, '2026-12-22T10:00:00.000Z')];
    expect(keys([], rows, board(), now, null, 3)).toEqual(['s7', 's6', 's5']);
  });
  it('keeps the newest up to the limit, queued and sending ones first', () => {
    const rows = [entry(7, '2026-12-22T09:00:00.000Z'), entry(6, '2026-12-22T09:00:00.000Z')];
    const outbox = [item(1, 'sending'), item(2, 'queued'), item(3, 'queued')];
    expect(keys(outbox, rows, board(), now, null, 4)).toEqual(['o3', 'o2', 'o1', 's7']);
    expect(keys(outbox, rows, board(), now, null, 2)).toEqual(['o3', 'o2']);
  });
  it('shows nothing from an outbox of only acked or only refused items', () => {
    expect(keys([item(1, 'acked'), item(2, 'acked')], [], board(), now, null, 3)).toEqual([]);
    expect(keys([item(1, 'refused'), item(2, 'refused')], [], board(), now, null, 3)).toEqual([]);
  });
});

describe('Late filter', () => {
  it('matches only beds with a late task', () => {
    const s = { kind: 'occupied', patientId: 'T-K3P-0001', label: 'x', pending: false } as const;
    expect(matches('Late', s, true)).toBe(true);
    expect(matches('Late', s, false)).toBe(false);
  });
});
