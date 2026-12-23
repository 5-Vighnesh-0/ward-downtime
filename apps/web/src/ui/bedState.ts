// What one bed card shows (design.md §10.4): the optimistic view compared with the confirmed board.
import type { AnyEvent, Bays, Board, Note } from '@wdb/shared';
import type { LedgerEntry, OutboxItem } from '../sync/db.ts';

export type CardState =
  | { kind: 'empty' }
  | { kind: 'occupied'; patientId: string; label: string; pending: boolean }
  | { kind: 'conflict'; count: number }
  | { kind: 'pendingOut'; patientId: string; label: string } // confirmed here, but a pending change moves them out
  | { kind: 'conflictOut' }; // a confirmed conflict that a pending change empties (e.g. Keep neither)

export function cardState(bedId: string, view: Board, confirmed: Board): CardState {
  const bed = view.beds[bedId];
  const was = confirmed.beds[bedId];
  if (bed?.status === 'conflict') return { kind: 'conflict', count: view.conflicts[bed.conflictId]?.candidates.length ?? 0 };
  if (bed?.status === 'occupied') {
    const label = view.patients[bed.occupant]?.label ?? '';
    const pending = was?.status !== 'occupied' || was.occupant !== bed.occupant || confirmed.patients[bed.occupant]?.label !== label;
    return { kind: 'occupied', patientId: bed.occupant, label, pending };
  }
  if (was?.status === 'occupied') return { kind: 'pendingOut', patientId: was.occupant, label: confirmed.patients[was.occupant]?.label ?? '' };
  if (was?.status === 'conflict') return { kind: 'conflictOut' };
  return { kind: 'empty' };
}

export interface TaskSummary {
  open: number;
  overdue: number;
}

/** Open tasks on a bed (FR-15). Overdue uses this tablet's clock: display only, never ordering (SEC-12). */
export function taskSummary(view: Board, bedId: string, now: number): TaskSummary {
  const open = Object.values(view.tasks ?? {}).filter((t) => t.bedId === bedId && t.status === 'open');
  return { open: open.length, overdue: open.filter((t) => t.dueAt !== null && Date.parse(t.dueAt) < now).length };
}

/** "2 tasks, 1 late": the card shows the same words, so they stay inside its accessible name (WCAG 2.5.3). */
export const taskWords = (t: TaskSummary | undefined): string[] =>
  !t || t.open === 0 ? [] : [`${t.open} ${t.open === 1 ? 'task' : 'tasks'}`, ...(t.overdue ? [`${t.overdue} late`] : [])];

/** "2 notes": handoff notes for the current occupant (notesFor), shown on the card like tasks. */
export const noteWords = (n: number): string[] => (n === 0 ? [] : [`${n} ${n === 1 ? 'note' : 'notes'}`]);

/** Accessible name of a bed tile. The tile's visible words (bed, name or status, in bed, notes, not sent, tasks) must be one
 *  unbroken run inside it (WCAG 2.5.3), so words only a screen reader hears go last. `inBed` ("3 h") is for an occupied bed only. */
export function cardName(bedLabel: string, s: CardState, tasks?: TaskSummary, notes = 0, inBed?: string): string {
  const n = noteWords(notes).map((w) => `, ${w}`).join('');
  const t = taskWords(tasks).map((w) => `, ${w}`).join('');
  switch (s.kind) {
    case 'empty':
      return `${bedLabel}, empty, ready${n}${t}`;
    case 'occupied': {
      const who = `${bedLabel}, ${s.label}${inBed ? `, in bed ${inBed}` : ''}${n}`;
      return s.pending ? `${who}, not sent${t}, not yet confirmed by ward server` : `${who}${t}, confirmed`;
    }
    case 'conflict':
      return `${bedLabel}, conflict: ${s.count} patients${n}${t}, charge nurse must choose`;
    case 'pendingOut':
      return `${bedLabel}, ${s.label}${n}, not sent${t}: move or discharge`;
    case 'conflictOut':
      return `${bedLabel}, conflict${n}, not sent${t}: waiting for ward server`;
  }
}

export const FILTERS = ['All', 'Empty', 'Conflict', 'Pending', 'Late'] as const;
export type Filter = (typeof FILTERS)[number];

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
      return (s.kind === 'occupied' && s.pending) || s.kind === 'pendingOut' || s.kind === 'conflictOut';
    case 'Late':
      return late;
  }
}

/** Handoff notes written for whoever is in the bed now (none when empty means notes written while it was empty), newest first. */
export function notesFor(view: Board, bedId: string): Note[] {
  const bed = view.beds[bedId];
  const occupant = bed?.status === 'occupied' ? bed.occupant : null;
  return (view.notes?.[bedId] ?? []).filter((n) => n.patientId === occupant).reverse();
}

/** Display-only bays (spec 2026-11-18 §1.2): bay order first, beds in no bay last under "Other beds". */
export function groupByBay<T extends { id: string }>(beds: T[], bays: Bays | null): { name: string; beds: T[] }[] {
  if (!bays?.length) return [{ name: 'All beds', beds }];
  const byId = new Map(beds.map((b) => [b.id, b]));
  const placed = new Set<string>();
  const groups = bays.map((bay) => ({
    name: bay.name,
    beds: bay.beds.flatMap((id) => {
      const b = byId.get(id);
      if (!b) return [];
      placed.add(id);
      return [b];
    }),
  }));
  const other = beds.filter((b) => !placed.has(b.id));
  return [...groups.filter((g) => g.beds.length > 0), ...(other.length ? [{ name: 'Other beds', beds: other }] : [])];
}

/** "50% full, 6 of 12" (spec 2026-12-22 §1). Counted as the cards show it: a conflict holds the bed, and so does an unsent change that would empty it. */
export function occupancy(view: Board, confirmed: Board = view): { occupied: number; total: number; free: number; percent: number } {
  const ids = Object.keys(view.beds);
  const occupied = ids.filter((id) => cardState(id, view, confirmed).kind !== 'empty').length;
  const total = ids.length;
  return { occupied, total, free: total - occupied, percent: total === 0 ? 0 : Math.round((occupied / total) * 100) };
}

/** Beds with an open task past its due time. Tablet clock: display only, never ordering (SEC-12). */
export function lateTaskBeds(view: Board, now: number): Set<string> {
  return new Set(Object.entries(view.beds).filter(([id]) => taskSummary(view, id, now).overdue > 0).map(([id]) => id));
}

const words = (label: string) => label.trim().split(/\s+/).filter(Boolean);
const firstLetter = (word: string) => ([...word][0] ?? '').toUpperCase(); // whole character: word[0] cuts an emoji in half
export const initials = (label: string): string => words(label).slice(0, 2).map(firstLetter).join('');
export const shortName = (label: string): string => {
  const [first, second] = words(label);
  return second ? `${first} ${firstLetter(second)}.` : (first ?? '');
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

/** "3 h", only when the ward server has confirmed the patient shown on the tile in this bed. `times` is serverTime by serverSeq. */
export function inBedText(bedId: string, state: CardState, confirmed: Board, times: Record<number, string>, now: number, clockOffsetMs: number | null): string | undefined {
  const was = confirmed.beds[bedId];
  if (state.kind !== 'occupied' || was?.status !== 'occupied' || was.occupant !== state.patientId) return undefined;
  const ms = timeInBedMs(times[was.placedAtSeq] ?? null, now, clockOffsetMs);
  if (ms === null) return undefined;
  return ms < 60_000 ? 'under 1 min' : relativeAge(ms);
}

export interface ActivityItem { key: string; bed: string | null; text: string; when: string; staffId: string }

/** Recent activity (spec §3): unsent changes first (newest queued first), then confirmed ones in server order (descending
 *  serverSeq). `acked` items are already in the ledger or about to be, and `refused` ones never happened, so both are left out. */
export function recentActivity(unsent: readonly OutboxItem[], confirmed: readonly LedgerEntry[], view: Board, now: number, clockOffsetMs: number | null, limit: number): ActivityItem[] {
  const queued = unsent.filter((o) => o.state !== 'acked' && o.state !== 'refused').reverse();
  const done = [...confirmed].sort((a, b) => b.serverSeq - a.serverSeq);
  return [
    ...queued.map((o) => ({ key: `o${o.deviceSeq}`, ...activityLine(o.event, view), when: 'Not sent', staffId: o.event.staffId })),
    ...done.map((r) => ({ key: `s${r.serverSeq}`, ...activityLine(r.event, view), when: relativeAge(timeInBedMs(r.serverTime, now, clockOffsetMs) ?? 0), staffId: r.event.staffId })),
  ].slice(0, limit);
}

/** One recent-activity line in plain words (spec §1, §3). */
export function activityLine(e: AnyEvent, view: Board): { bed: string | null; text: string } {
  const bed = (id: string | undefined) => (id ? (view.beds[id]?.label ?? id) : null);
  const who = (pid: string) => shortName(view.patients[pid]?.label ?? '');
  switch (e.type) {
    case 'ADMIT':
      return { bed: bed(e.payload.bedId), text: `${shortName(e.payload.label)} admitted` };
    case 'TRANSFER':
      return { bed: bed(e.payload.toBedId), text: `${who(e.payload.patientId)} moved from ${bed(e.payload.fromBedId)}` };
    case 'DISCHARGE':
      return { bed: bed(e.payload.bedId), text: `${who(e.payload.patientId)} discharged` };
    case 'RENAME': {
      const where = view.patients[e.payload.patientId]?.where;
      const text = `renamed to ${shortName(e.payload.label)}`;
      return where?.kind === 'bed' ? { bed: bed(where.bedId), text } : { bed: null, text: `patient ${text}` };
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
