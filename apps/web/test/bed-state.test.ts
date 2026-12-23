// Bed card states and accessible names (design.md §10.4, FR-10).
import { describe, expect, it } from 'vitest';
import { emptyBoard, replay, type AnyEvent, type Board } from '@wdb/shared';
import type { OutboxState } from '../src/sync/db.ts';
import {
  activityLine, cardName, cardState, FILTERS, groupByBay, inBedText, initials, lateTaskBeds, matches, notesFor, noteWords, occupancy, recentActivity, relativeAge, shortName,
  taskSummary, taskWords, timeInBedMs, type CardState,
} from '../src/ui/bedState.ts';

let n = 0;
const ev = (type: AnyEvent['type'], payload: object, basedOn = 0): AnyEvent =>
  ({ v: 1, eventId: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, type, deviceId: '00000000-0000-4000-8000-00000000000a', deviceSeq: n, staffId: 'S-0001', basedOn, hlc: '1762852443120.0.K3P', clientTime: '2026-11-11T09:14:03.120Z', payload, sig: 'A'.repeat(86) }) as AnyEvent;
const log = (...es: AnyEvent[]) => replay(es.map((event, i) => ({ serverSeq: i + 1, event })));

const ward = ev('WARD_CONFIGURED', { beds: [{ bedId: 'B01', label: 'Bed 1' }, { bedId: 'B02', label: 'Bed 2' }] });
const admitA = ev('ADMIT', { patientId: 'T-K3P-0001', label: 'Rowan Ashby', bedId: 'B01' });

const conflictThenKeepNeither = () => {
  const admitB = ev('ADMIT', { patientId: 'T-M7Q-0001', label: 'Mira Holt', bedId: 'B01' });
  const keep = ev('RESOLVE_CONFLICT', { conflictId: 'C-3', keep: 'NONE', candidatesSeen: [admitA.eventId, admitB.eventId] });
  return { confirmed: log(ward, admitA, admitB), keepNeither: log(ward, admitA, admitB, keep) };
};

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

  it('an unsent change that empties a confirmed conflict is conflictOut until confirmed', () => {
    const { confirmed, keepNeither } = conflictThenKeepNeither();
    expect(cardState('B01', keepNeither, confirmed)).toEqual({ kind: 'conflictOut' });
    expect(cardState('B01', keepNeither, keepNeither)).toEqual({ kind: 'empty' });
  });
});

describe('cardName', () => {
  const who = { patientId: 'T-K3P-0001', label: 'Rowan Ashby' };
  const states: Record<string, CardState> = {
    empty: { kind: 'empty' },
    confirmed: { kind: 'occupied', ...who, pending: false },
    pending: { kind: 'occupied', ...who, pending: true },
    conflict: { kind: 'conflict', count: 2 },
    pendingOut: { kind: 'pendingOut', ...who },
    conflictOut: { kind: 'conflictOut' },
  };
  const tasks = { open: 2, overdue: 1 };

  // [state, bare name, name with 2 tasks (1 late), 1 note and 3 h in bed]
  it.each([
    ['empty', 'Bed 4, empty, ready', 'Bed 4, empty, ready, 1 note, 2 tasks, 1 late'],
    ['confirmed', 'Bed 4, Rowan Ashby, confirmed', 'Bed 4, Rowan Ashby, in bed 3 h, 1 note, 2 tasks, 1 late, confirmed'],
    ['pending', 'Bed 4, Rowan Ashby, not sent, not yet confirmed by ward server', 'Bed 4, Rowan Ashby, in bed 3 h, 1 note, not sent, 2 tasks, 1 late, not yet confirmed by ward server'],
    ['conflict', 'Bed 4, conflict: 2 patients, charge nurse must choose', 'Bed 4, conflict: 2 patients, 1 note, 2 tasks, 1 late, charge nurse must choose'],
    ['pendingOut', 'Bed 4, Rowan Ashby, not sent: move or discharge', 'Bed 4, Rowan Ashby, 1 note, not sent, 2 tasks, 1 late: move or discharge'],
    ['conflictOut', 'Bed 4, conflict, not sent: waiting for ward server', 'Bed 4, conflict, 1 note, not sent, 2 tasks, 1 late: waiting for ward server'],
  ])('%s: says the status in words, never by colour alone', (key, bare, full) => {
    const s = states[key]!;
    expect(cardName('Bed 4', s)).toBe(bare);
    expect(cardName('Bed 4', s, { open: 0, overdue: 0 }, 0)).toBe(bare);
    expect(cardName('Bed 4', s, tasks, 1, '3 h')).toBe(full);
  });

  // The tile (BedCard in Board.tsx) shows: bed, name or status, in bed, notes, Not sent, tasks.
  it.each(Object.entries(states))('%s: the visible words, in tile order, are one unbroken run inside the name (WCAG 2.5.3)', (_key, s) => {
    const plain = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    for (const t of [undefined, { open: 1, overdue: 0 }, tasks])
      for (const notes of [0, 1, 2])
        for (const inBed of [undefined, '3 h']) {
          const visible = [
            'Bed 4',
            s.kind === 'empty' ? 'Empty ready' : s.kind === 'conflict' ? 'Conflict: 2 patients' : s.kind === 'conflictOut' ? 'Conflict' : s.label,
            ...(s.kind === 'occupied' && inBed ? [`In bed ${inBed}`] : []),
            ...noteWords(notes),
            ...((s.kind === 'occupied' && s.pending) || s.kind === 'pendingOut' || s.kind === 'conflictOut' ? ['Not sent'] : []),
            ...taskWords(t),
          ];
          expect(plain(cardName('Bed 4', s, t, notes, inBed))).toContain(plain(visible.join(' ')));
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
      [{ kind: 'conflictOut' }, ['All', 'Pending']],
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
  it('counts an unsent Keep neither as full until it is confirmed', () => {
    const { confirmed, keepNeither } = conflictThenKeepNeither();
    expect(occupancy(keepNeither, confirmed)).toEqual({ occupied: 1, total: 2, free: 1, percent: 50 });
    expect(occupancy(keepNeither, keepNeither)).toEqual({ occupied: 0, total: 2, free: 2, percent: 0 });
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
  it('never cuts a character in half', () => {
    expect(initials('🦊 Rowan')).toBe('🦊R');
    expect(shortName('Rowan 🦊fox')).toBe('Rowan 🦊.');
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

describe('inBedText', () => {
  const move = ev('TRANSFER', { patientId: 'T-K3P-0001', fromBedId: 'B01', toBedId: 'B02' });
  const admitted = log(ward, admitA); // ADMIT is serverSeq 2, the move serverSeq 3
  const moved = log(ward, admitA, move);
  const times = { 2: '2026-12-22T06:00:00.000Z', 3: '2026-12-22T11:00:00.000Z' };
  const now = Date.parse('2026-12-22T12:00:00Z');
  const text = (bedId: string, view: Board, confirmed: Board, t: Record<number, string> = times, at = now, offset: number | null = null) =>
    inBedText(bedId, cardState(bedId, view, confirmed), confirmed, t, at, offset);

  it('after a confirmed move, counts from the move, not from the admit', () => {
    expect(text('B01', admitted, admitted)).toBe('6 h');
    expect(text('B02', moved, moved)).toBe('1 h');
  });
  it('says nothing while the move is unsent, on either bed', () => {
    expect(text('B02', moved, admitted)).toBeUndefined();
    expect(text('B01', moved, admitted)).toBeUndefined();
  });
  it('says nothing when an unsent change puts a different patient in the bed', () => {
    const swapped = log(ward, admitA, ev('DISCHARGE', { patientId: 'T-K3P-0001', bedId: 'B01' }), ev('ADMIT', { patientId: 'T-M7Q-0001', label: 'Mira Holt', bedId: 'B01' }));
    expect(text('B01', swapped, admitted)).toBeUndefined();
  });
  it('keeps the time through an unsent rename', () => {
    expect(text('B01', log(ward, admitA, ev('RENAME', { patientId: 'T-K3P-0001', label: 'Rowan A' })), admitted)).toBe('6 h');
  });
  it('says nothing for an empty bed or before the server time is loaded', () => {
    expect(text('B02', admitted, admitted)).toBeUndefined();
    expect(text('B01', admitted, admitted, {})).toBeUndefined();
  });
  it('says "under 1 min" below a minute, and corrects for the clock offset', () => {
    const at = Date.parse(times[2]);
    expect(text('B01', admitted, admitted, times, at + 59_999)).toBe('under 1 min');
    expect(text('B01', admitted, admitted, times, at + 60_000)).toBe('1 min');
    expect(text('B01', admitted, admitted, times, at, 120_000)).toBe('2 min');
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
  it('says who was renamed when the patient has no bed', () => {
    const v = board();
    v.patients['T-M7Q-0001'] = { label: 'Una Unwin', where: { kind: 'unplaced' } };
    expect(activityLine(ev('RENAME', { patientId: 'T-M7Q-0001', label: 'Una Unwin' }), v)).toEqual({ bed: null, text: 'patient renamed to Una U.' });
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
