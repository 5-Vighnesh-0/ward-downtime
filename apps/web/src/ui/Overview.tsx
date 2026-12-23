// Overview row above the bays (spec 2026-12-22 §1; FR-1, FR-10, FR-15). Cards that filter the beds are toggles (aria-pressed).
import { copy } from '../copy.en.ts';
import type { ActivityItem, Filter } from './bedState.ts';
import { Button } from './kit.tsx';

const card = 'flex min-w-0 flex-col items-start gap-2 rounded-xl border border-border/40 bg-surface p-3';

export function Overview(p: {
  occ: { occupied: number; total: number; free: number; percent: number };
  late: number;
  conflicts: number;
  notSent: number;
  waiting: number;
  activity: ActivityItem[];
  filter: Filter;
  onFilter: (f: Filter) => void;
  onOpenUnplaced: () => void;
  onOpenChanges: () => void;
}) {
  const toggle = (f: Filter) => ({
    pressed: p.filter === f,
    variant: p.filter === f ? ('primary' as const) : ('secondary' as const),
    onClick: () => p.onFilter(p.filter === f ? 'All' : f),
  });
  const attention = [
    { f: 'Late' as const, n: p.late, text: copy.lateTasks(p.late), cls: 'text-status-pending' },
    { f: 'Conflict' as const, n: p.conflicts, text: copy.conflicts(p.conflicts), cls: 'text-status-conflict' },
    { f: 'Pending' as const, n: p.notSent, text: copy.notSent(p.notSent), cls: 'text-status-pending' },
  ].filter((a) => a.n > 0 || p.filter === a.f); // the active filter keeps its button at 0, or it could not be cleared
  return (
    // Sized by the space left for it, not the window: the side rail and an open bed panel take up to 38rem.
    <section aria-label="Ward overview" className="@container">
      <div className="grid grid-cols-1 gap-2 @min-[240px]:grid-cols-2 @min-[640px]:grid-cols-3 @min-[800px]:grid-cols-[1fr_1fr_1fr_2.4fr] @min-[960px]:grid-cols-[1.2fr_1fr_1.1fr_1.4fr_2fr]">
        <div className={card}>
          <p className="text-2xl font-bold tabular-nums">{p.occ.percent}% full</p>
          <p className="text-text-muted">
            {p.occ.occupied} of {p.occ.total} beds
          </p>
          <div aria-hidden="true" className="h-2 w-full overflow-hidden rounded-full bg-surface-raised">
            <div className="h-full bg-accent" style={{ width: `${p.occ.percent}%` }} />
          </div>
        </div>
        <div className={card}>
          <Button {...toggle('Empty')}>
            <span className="text-2xl font-bold tabular-nums">{p.occ.free}</span> free {p.occ.free === 1 ? 'bed' : 'beds'}
          </Button>
        </div>
        <div className={card}>
          <Button onClick={p.onOpenUnplaced}>{copy.waiting(p.waiting)}</Button>
        </div>
        <div className={`${card} @min-[640px]:col-span-3 @min-[960px]:col-span-1`}>
          <h2 className="font-semibold">Needs attention</h2>
          {attention.length === 0 && <p className="text-text-muted">{copy.nothingUrgent}</p>}
          <div className="flex flex-wrap gap-2">
            {attention.map((a) => (
              <Button key={a.f} {...toggle(a.f)}>
                <span className={p.filter === a.f ? '' : a.cls}>{a.text}</span>
              </Button>
            ))}
          </div>
        </div>
        <div className={`${card} col-span-full @min-[800px]:col-span-1 @min-[800px]:col-start-4 @min-[800px]:row-span-2 @min-[800px]:row-start-1 @min-[960px]:col-start-5 @min-[960px]:row-span-1`}>
          <h2 className="font-semibold">Recent activity</h2>
          {p.activity.length === 0 ? (
            <p className="text-text-muted">{copy.noActivity}</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {p.activity.map((a) => (
                <li key={a.key}>
                  {a.bed && <span className="font-semibold">{a.bed} · </span>}
                  {a.text}
                  <span className="text-text-muted">
                    {' '}
                    · {a.when} · <span className="whitespace-nowrap">{a.staffId}</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
          <Button onClick={p.onOpenChanges}>My changes</Button>
        </div>
      </div>
    </section>
  );
}
