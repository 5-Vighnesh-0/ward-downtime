# Board Overview and Richer Bed Tiles Implementation Plan

> **Overridden in part:** the spec's owner decisions and the later review fixes override this plan where they differ.

> **For agentic workers:** run in stages: **Stage 1** programmers P1, P2, P3 in parallel (separate files), **Stage 2** testers T1, T2, **Stage 3** five reviewers R1–R5 (read-only), **Stage 4** fixes, final checks, PR. Steps use checkbox (`- [ ]`) syntax. Spec: `docs/superpowers/specs/2026-12-22-board-overview-design.md`.

**Goal:** the Board screen gets an overview row (how full, free beds, needs attention, waiting, recent activity), richer bed tiles (initials, time in bed, notes, task chip) and the Atkinson Hyperlegible font, with no server or sync change.

**Architecture:** pure helpers in `apps/web/src/ui/bedState.ts` compute every number from the tablet's own state; two small engine reads fetch ledger entries (`serverTime` by `serverSeq`, newest entries) from Dexie; a new `Overview` component and an updated `BedCard` render them in `apps/web/src/screens/Board.tsx`. The font is self-hosted and precached.

**Tech Stack:** TypeScript strict, React 19, Tailwind 4 `@theme` tokens, Dexie, vite-plugin-pwa (Workbox), Vitest + fake-indexeddb, Playwright.

## Global Constraints

- Work only in the worktree `.claude/worktrees/board-overview`, branch `feat/board-overview`. Never touch `main`; never force-push.
- Read `CLAUDE.md`, the spec, and `apps/web/src/screens/Board.tsx` first.
- SYNTHETIC DATA ONLY; `pnpm check:synthetic` must pass.
- Locked: event log, server ordering, one patient per bed, human conflict resolution, no CRDT, no last-write-wins. **Ordering never uses client clocks**: recent activity orders by `serverSeq`; times are display only.
- No server, API, database, event-schema or reducer changes. No new npm dependencies. The only new third-party asset is the Atkinson Hyperlegible font (owner approved 2026-12-22).
- Safety colours fixed: conflict `status-conflict` (red), not sent `status-pending` (amber), empty dashed outline; every status is a word plus a shape.
- Accessibility (NFR-A11y): base 18 px; body text ≥ 16 px; tile meta and chips ≥ 14 px (Tailwind `text-sm` is 0.875rem = 15.75 px at the 18 px root); contrast ≥ 4.5:1; targets ≥ 48 px (`min-h-12`); toggles use `aria-pressed`; visible words stay inside accessible names (WCAG 2.5.3).
- Commits: explicit paths only, never `git add -A`/`.`; messages name requirement IDs (FR-1, FR-10, FR-15, FR-16, NFR-A11y); no attribution lines; never commit `CLAUDE.md` changes made by tools or `.claude-swarm/`.
- Done per task: `pnpm --filter @wdb/web test`, `pnpm --filter @wdb/web typecheck`, `pnpm lint`, `pnpm check:synthetic` pass. Testers run `pnpm e2e`.
- Names used across tasks (do not rename): `occupancy`, `lateTaskBeds`, `initials`, `shortName`, `relativeAge`, `timeInBedMs`, `activityLine`, `recentActivity`, `Filter` (adds `'Late'`, removes `'Occupied'`), `engine.serverTimes(seqs)`, `engine.recentEntries(limit)`, component `Overview`.

---

## Stage 1 — Programmers

### Task 1 (P1): Board helpers

**Files:**
- Modify: `apps/web/src/ui/bedState.ts`
- Test: `apps/web/test/bed-state.test.ts`

**Interfaces:**
- Produces:
  - `occupancy(view: Board): { occupied: number; total: number; free: number; percent: number }`
  - `lateTaskBeds(view: Board, now: number): Set<string>`
  - `initials(label: string): string`
  - `shortName(label: string): string` ("Maxine Wilkinson" → "Maxine W.")
  - `relativeAge(ms: number): string` (`"25 min"`, `"3 h"`, `"2 d"`; under a minute `"just now"`)
  - `timeInBedMs(placedServerTime: string | null, now: number, clockOffsetMs: number | null): number | null`
  - `activityLine(e: AnyEvent, view: Board): { bed: string | null; text: string }`
  - `recentActivity(unsent: OutboxItem[], confirmed: LedgerEntry[], view: Board, now: number, clockOffsetMs: number | null, limit: number): ActivityItem[]` and `interface ActivityItem { key: string; bed: string | null; text: string; when: string; staffId: string }` (exported from bedState.ts)
  - `Filter = 'All' | 'Empty' | 'Conflict' | 'Pending' | 'Late'`; `matches(f, s, late?: boolean)`
  - `taskWords` now says `"1 late"` instead of `"1 overdue"`

- [ ] **Step 1: Write the failing tests** — append to `apps/web/test/bed-state.test.ts` (keep its existing imports; add the new names to the import list and remove `countLabel`):

```ts
import { emptyBoard, type AnyEvent, type Board } from '@wdb/shared';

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
});

describe('recentActivity', () => {
  const ev = (type: string, payload: object, staffId = 'S-0903') => ({ type, payload, staffId }) as unknown as AnyEvent;
  it('puts unsent changes first, then confirmed ones by descending serverSeq, never by time', () => {
    const v = board();
    const now = Date.parse('2026-12-22T12:00:00Z');
    const confirmed = [
      { serverSeq: 7, serverTime: '2026-12-22T09:00:00.000Z', prevHash: '', hash: '', event: ev('TASK_CREATED', { bedId: 'B01', title: 'Obs' }) },
      { serverSeq: 6, serverTime: '2026-12-22T11:50:00.000Z', prevHash: '', hash: '', event: ev('HANDOFF_NOTE_ADDED', { bedId: 'B01', text: 'x' }) },
    ];
    const unsent = [
      { deviceSeq: 1, eventId: 'a', state: 'queued', event: ev('DISCHARGE', { patientId: 'T-K3P-0001', bedId: 'B01' }, 'S-0001') },
      { deviceSeq: 2, eventId: 'b', state: 'acked', event: ev('TASK_CREATED', { bedId: 'B01', title: 'x' }) },
    ] as const;
    const out = recentActivity([...unsent], confirmed, v, now, null, 3);
    expect(out.map((a) => [a.text, a.when])).toEqual([['Maxine W. discharged', 'Not sent'], ['task added', '3 h'], ['note added', '10 min']]);
    expect(out[0]?.staffId).toBe('S-0001');
  });
});

describe('Late filter', () => {
  it('matches only beds with a late task', () => {
    const s = { kind: 'occupied', patientId: 'T-K3P-0001', label: 'x', pending: false } as const;
    expect(matches('Late', s, true)).toBe(true);
    expect(matches('Late', s, false)).toBe(false);
  });
});
```

  Also update the existing tests that change: in the `matches` table drop `'Occupied'` from every expected list and remove the `Occupied` row expectations; delete the `describe('countLabel', …)` block; wherever `taskWords`/`cardName` expectations say `"overdue"`, change to `"late"`.
- [ ] **Step 2: Run:** `pnpm --filter @wdb/web exec vitest run test/bed-state.test.ts` → FAIL (names not exported).
- [ ] **Step 3: Implement in `apps/web/src/ui/bedState.ts`** (add `import type { AnyEvent } from '@wdb/shared';` and `import type { LedgerEntry, OutboxItem } from '../sync/db.ts';`):

```ts
/** "50% full · 6 of 12" (spec 2026-12-22 §1). A conflict holds the bed, so it counts as occupied. */
export function occupancy(view: Board): { occupied: number; total: number; free: number; percent: number } {
  const beds = Object.values(view.beds);
  const occupied = beds.filter((b) => b.status !== 'empty').length;
  const total = beds.length;
  return { occupied, total, free: total - occupied, percent: total === 0 ? 0 : Math.round((occupied / total) * 100) };
}

/** Beds with an open task past its due time. Tablet clock: display only, never ordering (SEC-12). */
export function lateTaskBeds(view: Board, now: number): Set<string> {
  return new Set(Object.entries(view.beds).filter(([id]) => taskSummary(view, id, now).overdue > 0).map(([id]) => id));
}

const words = (label: string) => label.trim().split(/\s+/).filter(Boolean);
export const initials = (label: string): string => words(label).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? '').join('');
export const shortName = (label: string): string => {
  const [first, second] = words(label);
  return second ? `${first} ${second[0]?.toUpperCase()}.` : (first ?? '');
};

/** "25 min", "3 h", "2 d": display only. */
export function relativeAge(ms: number): string {
  if (ms < 60_000) return 'just now';
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} min`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)} h`;
  return `${Math.floor(ms / 86_400_000)} d`;
}

/** Age of a server timestamp on this tablet. clockOffsetMs is server minus tablet (SEC-28); display only. */
export function timeInBedMs(placedServerTime: string | null, now: number, clockOffsetMs: number | null): number | null {
  if (!placedServerTime) return null;
  return Math.max(0, now + (clockOffsetMs ?? 0) - Date.parse(placedServerTime));
}

export interface ActivityItem { key: string; bed: string | null; text: string; when: string; staffId: string }

/** Recent activity (spec §3): unsent changes first (newest queued first), then confirmed ones in server order (descending
 *  serverSeq). `acked` items are already in the ledger or about to be, so they are left out to avoid showing them twice. */
export function recentActivity(unsent: readonly OutboxItem[], confirmed: readonly LedgerEntry[], view: Board, now: number, clockOffsetMs: number | null, limit: number): ActivityItem[] {
  const queued = unsent.filter((o) => o.state !== 'acked').slice().reverse();
  const done = [...confirmed].sort((a, b) => b.serverSeq - a.serverSeq);
  return [
    ...queued.map((o) => ({ key: `o${o.deviceSeq}`, ...activityLine(o.event, view), when: 'Not sent', staffId: o.event.staffId })),
    ...done.map((r) => ({ key: `s${r.serverSeq}`, ...activityLine(r.event, view), when: relativeAge(timeInBedMs(r.serverTime, now, clockOffsetMs) ?? 0), staffId: r.event.staffId })),
  ].slice(0, limit);
}

/** One recent-activity line in plain words (spec §1, §3). */
export function activityLine(e: AnyEvent, view: Board): { bed: string | null; text: string } {
  const bed = (id: string | undefined) => (id ? (view.beds[id]?.label ?? id) : null);
  const who = (pid: string, fallback = '') => shortName(view.patients[pid]?.label ?? fallback);
  switch (e.type) {
    case 'ADMIT':
      return { bed: bed(e.payload.bedId), text: `${shortName(e.payload.label)} admitted` };
    case 'TRANSFER':
      return { bed: bed(e.payload.toBedId), text: `${who(e.payload.patientId)} moved from ${bed(e.payload.fromBedId)}` };
    case 'DISCHARGE':
      return { bed: bed(e.payload.bedId), text: `${who(e.payload.patientId)} discharged` };
    case 'RENAME': {
      const where = view.patients[e.payload.patientId]?.where;
      return { bed: where?.kind === 'bed' ? bed(where.bedId) : null, text: `renamed to ${shortName(e.payload.label)}` };
    }
    case 'TASK_CREATED':
      return { bed: bed(e.payload.bedId), text: 'task added' };
    case 'TASK_COMPLETED':
      return { bed: bed(view.tasks[e.payload.taskId]?.bedId), text: 'task done' };
    case 'HANDOFF_NOTE_ADDED':
      return { bed: bed(e.payload.bedId), text: 'note added' };
    case 'RESOLVE_CONFLICT':
      return { bed: null, text: 'conflict resolved' };
    case 'WARD_CONFIGURED':
      return { bed: null, text: 'ward beds set up' };
  }
}
```

  Then change `taskWords` (`"overdue"` → `"late"`), `FILTERS` to `['All', 'Empty', 'Conflict', 'Pending', 'Late'] as const`, and `matches`:

```ts
/** Board filters (spec 2026-12-22 §1): reached through the overview cards. `late` comes from lateTaskBeds. */
export function matches(f: Filter, s: CardState, late = false): boolean {
  switch (f) {
    case 'All':
      return true;
    case 'Empty':
      return s.kind === 'empty';
    case 'Conflict':
      return s.kind === 'conflict';
    case 'Pending':
      return (s.kind === 'occupied' && s.pending) || s.kind === 'pendingOut';
    case 'Late':
      return late;
  }
}
```

  Delete `countLabel` (its only caller is the counts row that Task 3 replaces; P2 must not use it).
- [ ] **Step 4: Run** the test file, then `pnpm --filter @wdb/web test` and `pnpm --filter @wdb/web typecheck`. Board.tsx will fail typecheck until P2's Task 3 lands (it imports `countLabel`): coordinate — P2 removes that import in Task 3. If you finish first, commit anyway and tell P2.
- [ ] **Step 5: Commit:** `git add apps/web/src/ui/bedState.ts apps/web/test/bed-state.test.ts && git commit -m "feat(web): board overview helpers (FR-1, FR-10, FR-15)"`

### Task 2 (P1): Two engine reads

**Files:**
- Modify: `apps/web/src/sync/engine.ts`
- Test: `apps/web/test/engine-reads.test.ts` (create; follow the fake-indexeddb setup used by the existing engine tests in `apps/web/test/`)

**Interfaces:**
- Produces:
  - `engine.serverTimes(seqs: number[]): Promise<Record<number, string>>` — `serverTime` for each confirmed `serverSeq` found in the ledger (missing ones left out).
  - `engine.recentEntries(limit: number): Promise<LedgerEntry[]>` — newest confirmed entries by **descending serverSeq**.

- [ ] **Step 1: Failing test:** open a test database (as the existing engine tests do), `bulkPut` three ledger entries with `serverSeq` 1, 2, 3 and `serverTime` values deliberately **not** in seq order (e.g. seq 3 has the oldest time); assert `recentEntries(2)` returns seq 3 then 2 (server order wins over times), and `serverTimes([2, 9])` returns `{ 2: <time of seq 2> }`.
- [ ] **Step 2: Run:** `pnpm --filter @wdb/web exec vitest run test/engine-reads.test.ts` → FAIL.
- [ ] **Step 3: Implement** next to `myConfirmed` in `engine.ts`:

```ts
  /** serverTime of confirmed entries (time in bed, spec 2026-12-22 §3). Display only: never used for ordering. */
  async serverTimes(seqs: number[]): Promise<Record<number, string>> {
    const rows = await this.#db.events.bulkGet([...new Set(seqs)].filter((n) => n > 0));
    return Object.fromEntries(rows.flatMap((r) => (r ? [[r.serverSeq, r.serverTime]] : [])));
  }

  /** Newest confirmed ward changes, in server order (recent activity). */
  async recentEntries(limit: number): Promise<LedgerEntry[]> {
    return this.#db.events.orderBy('serverSeq').reverse().limit(limit).toArray();
  }
```

- [ ] **Step 4: Run** the test, the web suite and typecheck → PASS.
- [ ] **Step 5: Commit:** `git add apps/web/src/sync/engine.ts apps/web/test/engine-reads.test.ts && git commit -m "feat(web): engine reads for time in bed and recent activity (FR-1)"`

### Task 3 (P2): Overview row

**Files:**
- Create: `apps/web/src/ui/Overview.tsx`
- Modify: `apps/web/src/screens/Board.tsx` (replace the `role="group" aria-label="Show beds"` counts row; remove the `countLabel` import), `apps/web/src/App.tsx` (pass `onOpenUnplaced` and `onOpenChanges` to `BoardScreen`), `apps/web/src/copy.en.ts`

**Interfaces:**
- Consumes (Task 1/2): `occupancy`, `lateTaskBeds`, `recentActivity`, `ActivityItem`, `matches`, `Filter`, `engine.recentEntries`.
- Produces: `BoardScreen` props `onOpenUnplaced: () => void`, `onOpenChanges: () => void`.

- [ ] **Step 1: `Overview.tsx`:**

```tsx
// Overview row (spec 2026-12-22 §1): one row above the bays, wraps below 900 px. Cards that filter are toggles (aria-pressed).
import type { ReactNode } from 'react';
import { Button } from './kit.tsx';
import type { ActivityItem, Filter } from './bedState.ts';

export function Overview(p: {
  occ: { occupied: number; total: number; free: number; percent: number };
  late: number; conflicts: number; notSent: number; waiting: number;
  activity: ActivityItem[];
  filter: Filter; onFilter: (f: Filter) => void;
  onOpenUnplaced: () => void; onOpenChanges: () => void;
}) {
  const toggle = (f: Filter) => p.onFilter(p.filter === f ? 'All' : f);
  const card = 'flex min-w-0 flex-col gap-1 rounded-xl border border-border/40 bg-surface p-3';
  const attention: ReactNode[] = [
    p.late > 0 && <Button key="l" pressed={p.filter === 'Late'} onClick={() => toggle('Late')}><span className="text-status-pending">{p.late} late {p.late === 1 ? 'task' : 'tasks'}</span></Button>,
    p.conflicts > 0 && <Button key="c" pressed={p.filter === 'Conflict'} onClick={() => toggle('Conflict')}><span className="text-status-conflict">{p.conflicts} {p.conflicts === 1 ? 'conflict' : 'conflicts'}</span></Button>,
    p.notSent > 0 && <Button key="n" pressed={p.filter === 'Pending'} onClick={() => toggle('Pending')}><span className="text-status-pending">{p.notSent} not sent</span></Button>,
  ].filter(Boolean);
  return (
    <section aria-label="Ward overview" className="grid grid-cols-2 gap-2 min-[900px]:grid-cols-[1.2fr_1fr_1.4fr_1fr_2fr]">
      <div className={card}>
        <p className="text-2xl font-bold tabular-nums">{p.occ.percent}% full</p>
        <p className="text-text-muted">{p.occ.occupied} of {p.occ.total} beds</p>
        <div role="img" aria-label={`${p.occ.percent}% of beds full`} className="h-2 overflow-hidden rounded-full bg-surface-raised">
          <div className="h-full bg-accent" style={{ width: `${p.occ.percent}%` }} />
        </div>
      </div>
      <div className={card}>
        <Button pressed={p.filter === 'Empty'} onClick={() => toggle('Empty')}><span className="text-2xl font-bold tabular-nums">{p.occ.free}</span> free {p.occ.free === 1 ? 'bed' : 'beds'}</Button>
      </div>
      <div className={card}>
        <p className="font-semibold">Needs attention</p>
        {attention.length ? <div className="flex flex-wrap gap-2">{attention}</div> : <p className="text-text-muted">Nothing needs attention</p>}
      </div>
      <div className={card}>
        <Button onClick={p.onOpenUnplaced}>{p.waiting === 0 ? 'No one waiting' : `${p.waiting} waiting for a bed`}</Button>
      </div>
      <div className={`${card} col-span-2 min-[900px]:col-span-1`}>
        <p className="font-semibold">Recent activity</p>
        {p.activity.length === 0 ? <p className="text-text-muted">No changes yet</p> : (
          <ul className="flex flex-col gap-1 text-sm">
            {p.activity.map((a) => (
              <li key={a.key}>{a.bed && <span className="font-semibold">{a.bed} · </span>}{a.text}<span className="text-text-muted"> · {a.when} · {a.staffId}</span></li>
            ))}
          </ul>
        )}
        <Button onClick={p.onOpenChanges}>See all</Button>
      </div>
    </section>
  );
}
```

- [ ] **Step 2: Wire it in `BoardScreen`** (Board.tsx): add props `onOpenUnplaced`, `onOpenChanges`. Compute:

```tsx
  const late = lateTaskBeds(s.view, now);
  const occ = occupancy(s.view);
  const waiting = Object.values(s.view.patients).filter((p) => p.where.kind === 'unplaced').length; // same rule as the Unplaced screen
  const [recent, setRecent] = useState<LedgerEntry[]>([]);
  useEffect(() => void engine.recentEntries(3).then(setRecent), [engine, s.view.atSeq]);
  const activity = recentActivity(s.outbox, recent, s.view, now, s.clockOffsetMs, 3);
```

  Render `<Overview … filter={filter} onFilter={setFilter} …/>` where the counts row was; filtering uses `matches(filter, b.state, late.has(b.id))`. Keep "No beds match this filter." Add `onOpenUnplaced={() => setTab('unplaced')}` and `onOpenChanges={() => setTab('changes')}` in `App.tsx` where `BoardScreen` is rendered.
- [ ] **Step 3: Test** (`apps/web/test/overview.test.tsx` only if the project already renders components in unit tests; otherwise this is covered by T2's browser tests — check `apps/web/test/` and follow the existing pattern). Run `pnpm --filter @wdb/web test`, `typecheck`, `lint`.
- [ ] **Step 4: Commit:** `git add apps/web/src/ui/Overview.tsx apps/web/src/screens/Board.tsx apps/web/src/App.tsx apps/web/src/copy.en.ts && git commit -m "feat(web): board overview row (FR-1, FR-10, FR-15, NFR-A11y)"`

### Task 4 (P2): Richer bed tiles and bay fullness

**Files:**
- Modify: `apps/web/src/screens/Board.tsx` (`BedCard`, bay heading), `apps/web/src/ui/bedState.ts` only for `cardName` (coordinate with P1: P1 owns bedState.ts until Task 1 is committed)

**Interfaces:**
- Consumes: `initials`, `relativeAge`, `timeInBedMs`, `engine.serverTimes`.

- [ ] **Step 1:** In `BoardScreen`, fetch placed times for confirmed occupants:

```tsx
  const placedSeqs = Object.entries(s.confirmed.beds).flatMap(([id, b]) =>
    b.status === 'occupied' && s.view.beds[id]?.status === 'occupied' && (s.view.beds[id] as { occupant: string }).occupant === b.occupant ? [b.placedAtSeq] : []);
  const [times, setTimes] = useState<Record<number, string>>({});
  useEffect(() => void engine.serverTimes(placedSeqs).then(setTimes), [engine, s.confirmed.atSeq]);
```

  and pass `placedAt={confirmedBed?.status === 'occupied' ? times[confirmedBed.placedAtSeq] ?? null : null}` to each `BedCard`.
- [ ] **Step 2:** In `BedCard`: before the name, `<span aria-hidden="true" className="mr-2 inline-flex h-7 w-7 items-center justify-center rounded-full bg-surface-raised text-sm font-bold text-accent">{initials(state.label)}</span>`; meta line parts become: `In bed ${relativeAge(ms)}` (when `timeInBedMs(placedAt, now, s.clockOffsetMs)` is not null), notes, then the pending "Not sent" as today. Task words move to a chip: `<span className={`rounded-full px-2 py-0.5 text-sm font-semibold ${tasks.overdue ? 'bg-status-pending-bg text-status-pending' : 'bg-surface-raised text-text'}`}>{taskWords(tasks).join(' · ')}</span>`. Empty tiles read "Empty · ready". `cardName` gains an optional `inBed?: string` appended as `, in bed 3 h` so the accessible name keeps the visible words.
- [ ] **Step 3:** Bay heading: `{g.name} · {full} of {g.beds.length} full` where `full` counts the group's beds whose state is not empty.
- [ ] **Step 4:** Run web tests, typecheck, lint; manually check one occupied, one empty, one conflict, one not-sent tile in `pnpm --filter @wdb/web dev` against the local server if available.
- [ ] **Step 5: Commit:** `git add apps/web/src/screens/Board.tsx apps/web/src/ui/bedState.ts && git commit -m "feat(web): bed tiles with initials, time in bed and task chips; bay fullness (FR-1, FR-15, NFR-A11y)"`

### Task 5 (P3): Font and docs

**Files:**
- Create: `apps/web/public/fonts/AtkinsonHyperlegible-Regular.woff2`, `apps/web/public/fonts/AtkinsonHyperlegible-Bold.woff2`, `apps/web/public/fonts/OFL.txt` (or the licence file the official release ships)
- Modify: `apps/web/src/styles/tokens.css`, `apps/web/vite.config.ts` (precache), `design.md` (§10 visual system, board screen), `README.md` (demo link), `docs/runbooks/RB-DEMO.md` (step 5)

- [ ] **Step 1: Get the font from the official source only** (the Braille Institute release or the official `googlefonts` repository on GitHub). **Ask the orchestrator (the owner approves downloads) before downloading**, state the URL and file sizes, then download into a new empty folder outside the repo, check the licence file says SIL Open Font License, and copy only the two `.woff2` files (Regular 400, Bold 700) and the licence into `apps/web/public/fonts/`. Record the source URL and version in the commit message. If the official release has no `.woff2`, stop and ask.
- [ ] **Step 2: `tokens.css`** — before `@theme`:

```css
/* Atkinson Hyperlegible (Braille Institute, SIL OFL 1.1; public/fonts/OFL.txt). Self-hosted so the board works offline. */
@font-face { font-family: 'Atkinson Hyperlegible'; src: url('/fonts/AtkinsonHyperlegible-Regular.woff2') format('woff2'); font-weight: 400; font-style: normal; font-display: swap; }
@font-face { font-family: 'Atkinson Hyperlegible'; src: url('/fonts/AtkinsonHyperlegible-Bold.woff2') format('woff2'); font-weight: 700; font-style: normal; font-display: swap; }
```

  and `--font-sans: 'Atkinson Hyperlegible', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;`
- [ ] **Step 3: `vite.config.ts`** — `globPatterns: ['**/*.{js,css,html,svg,woff2}']` so the service worker precaches the fonts (offline).
- [ ] **Step 4: `design.md`** — §10: board overview row, tile contents, font choice and licence, filters (Empty, Conflict, Pending, Late; Occupied removed). Plain, short.
- [ ] **Step 4b: Follow-ups left from the Vercel demo (FR-17):** in `README.md` add one line under the intro: the recruiter demo is live at https://ward-downtime.vercel.app (synthetic data, resets nightly). In `docs/runbooks/RB-DEMO.md` setup step 5, replace the "Enable access to System Environment Variables" instruction: current Vercel projects expose system variables by default (NOT VERIFIED in Vercel's docs); confirm instead that the production build log shows `wdb_app password set` and `migrations applied` (seen on the first deploy, 2026-12-22). Add both files to this task's commit.
- [ ] **Step 5:** `pnpm --filter @wdb/web build` and check `dist/sw.js` lists both font files; `pnpm lint`; `pnpm check:synthetic`. **Commit:** `git add apps/web/public/fonts apps/web/src/styles/tokens.css apps/web/vite.config.ts design.md README.md docs/runbooks/RB-DEMO.md && git commit -m "feat(web): Atkinson Hyperlegible, self-hosted and precached; demo link and RB-DEMO fix (FR-16, FR-17, NFR-A11y)"`

---

## Stage 2 — Testers (after P1–P3 finish)

### Task 6 (T1): Unit and logic validation
- [ ] Re-run `pnpm --filter @wdb/web test` 3 times; add cases: occupancy with 0 beds and all beds full; `activityLine` for an unknown bed ID (shows the ID); `recentActivity` with more items than the limit and with only acked outbox items; `timeInBedMs` with a large negative clock offset never below 0. Report bugs to the owning programmer through the orchestrator; do not change production code. Commit tests only.

### Task 7 (T2): Browser validation
**Files:** `apps/web/e2e/a11y.spec.ts` (replace the "Show beds" filter test), create `apps/web/e2e/overview.spec.ts`, update other specs that used the old filter buttons or the word "overdue".
- [ ] Cases on Chromium, Firefox, WebKit: "free beds" toggles the Empty filter and a second tap clears it (`aria-pressed`); "late tasks", "conflict" and "not sent" toggles filter correctly; "waiting for a bed" opens Unplaced; "See all" opens My changes; recent activity shows a new admit at the top within a few seconds, and an offline admit shows "Not sent"; the tile shows initials and "In bed"; the page's computed `font-family` starts with Atkinson Hyperlegible and the font request is served from the app (and from the service worker cache when offline); axe (A11Y-01) and keyboard-only (A11Y-02) pass on the new board.
- [ ] Run `pnpm e2e` in full once, the new spec with `--repeat-each=3`; retake README screenshots with `WDB_SCREENSHOTS=1 pnpm e2e --project=chromium e2e/screenshots.spec.ts` and commit them.

---

## Stage 3 — Reviewers (read-only, in parallel, after both testers)

Each reads the spec, this plan and `git diff origin/main...HEAD`, and reports file:line, severity (blocker / should-fix / nit), failure and fix.
- **R1 Correctness:** helpers, engine reads, Board wiring, edge cases (no beds, all full, unknown IDs, pending vs confirmed occupant).
- **R2 Security and privacy:** no new network calls; font from the official source with its licence; CSP unchanged and satisfied; nothing logs patient labels.
- **R3 Sync and ordering:** recent activity ordered by serverSeq only; no client time used for ordering; no reducer, schema or server change.
- **R4 Usability and accessibility:** contrast, sizes, 48 px targets, `aria-pressed`, accessible names include visible words, layout at 320 px, 390 px, 900 px and 1280 px, fonts readable.
- **R5 Docs and tests:** design.md and screenshots updated, tests meaningful (no vacuous assertions), requirement IDs in commits, nothing from tools committed.

## Stage 4 — Orchestrator
- [ ] Send blockers and should-fixes to the owning programmer; testers re-run after fixes.
- [ ] Final gate: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm check:synthetic`, `pnpm e2e`; Open Code Review (or delegate mode if its provider fails).
- [ ] Push `feat/board-overview` and open a PR to `main` titled `Board overview and richer bed tiles (FR-1, FR-10, FR-15, FR-16)`; no attribution lines; do not merge. Merging redeploys the Vercel demo automatically.
