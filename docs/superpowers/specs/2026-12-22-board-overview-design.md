# Board overview and richer bed tiles

Date: 2026-12-22. Status: approved in a brainstorm with mockups (`.superpowers/brainstorm/1176085-1797973346/`). Requirements: FR-1 (show every bed with occupant, status and sync state), FR-10 (pending visibly differs), FR-15 (tasks and notes), FR-16 (branding), NFR-A11y.

## Why

The owner finds the board plain: mostly white and grey, flat tiles with only a bed number and a name, no summary of the ward, and basic type. The owner chose direction **A, "calm, but with information"**: keep the Clinical calm look from `2026-11-18-board-redesign-and-easy-setup-design.md` §1.1 and add information and polish, not a new style.

## Locked decisions this does not touch

Event log, server ordering, one patient per bed, human conflict resolution, no CRDT, no last-write-wins, ordering never from client clocks. Fixed safety colours: conflict red, "not sent" amber, empty grey dashed outline; every status is a word plus a shape, never colour alone. No server, API, database or event changes.

## 1. Overview row

One row above the bays on the Board screen. It replaces today's counts row of filter buttons (`countLabel` buttons in `apps/web/src/screens/Board.tsx`). Below 900 px wide it wraps to two rows.

| Card | Shows | Tap |
|---|---|---|
| How full | "50% full · 6 of 12" and a fullness bar in the accent colour | none (not a button) |
| Free beds | "6 free beds" | toggles the Empty filter |
| Needs attention | "2 late tasks" (amber), "1 conflict" (red), "1 not sent" (amber); each line only when its count is above 0; "Nothing needs attention" when all are 0 | each line is its own toggle: late tasks → beds with a late task, conflict → Conflict filter, not sent → Pending filter |
| Waiting for a bed | "1 waiting" ("No one waiting" at 0) | opens the Unplaced screen |
| Recent activity | the 3 newest changes, e.g. "Bed 2 · Maxine W. admitted · 10 min · S-0903"; unsent ones end "· Not sent" instead of a time; "No changes yet" when empty | "See all" opens My changes |

- The Occupied filter goes away (occupied = not free); the Empty, Conflict and Pending filters stay, now reached through the cards; a new "late tasks" filter is added.
- Filters keep today's behaviour: one active at a time, tapping the active one again clears it, `aria-pressed` on toggles, "No beds match this filter." when none match.
- Every card number has a text label next to it, so screen readers read "6 free beds", not "6".

## 2. Bed tiles

Each occupied tile shows, in this order:
1. Bed number, large, in the accent colour (as today).
2. An initials circle (first letters of the first two words of the patient label, upper case; one letter when the label is one word), then the patient label. The circle is `aria-hidden`; the name is the accessible text.
3. One meta line: "In bed 3 h" (or "In bed 25 min", "In bed 2 d") and "1 note" / "2 notes" when there are notes.
4. A task chip "2 tasks · 1 late" (amber when anything is late, neutral otherwise), only when the bed has open tasks.

Empty tiles: dashed outline, bed number, "Empty · ready". Conflict and not-sent tiles keep today's outline, colour and words. Bay headings add how full the bay is: "Bay A · 4 of 6 full". The tile's accessible name (today's `cardName`) adds the time in bed.

## 3. Where the numbers come from (all on the tablet, offline)

New pure functions in `apps/web/src/ui/bedState.ts`, unit-tested:
- `occupancy(view)` → `{ occupied, total, free, percent }` (beds in conflict count as occupied).
- `lateTaskBeds(view, now)` → bed IDs with a late open task (uses the existing `taskSummary`).
- `timeInBed(ledger, view, bedId)` → the `serverTime` of the newest **confirmed** ledger entry that put the bed's current patient in that bed (ADMIT, TRANSFER into it, or a conflict resolution keeping them), or `null` when that change is not confirmed yet (the tile then shows "Not sent" as today). The relative text uses the tablet clock corrected by the known server clock offset (SEC-28 header); display only.
- `recentActivity(ledger, outbox, limit)` → newest first: unsent outbox items first (newest queued first), then confirmed ledger entries by **descending serverSeq**, never by client time. Each item: bed label, short patient label ("Maxine W."), a plain verb (admitted, moved, discharged, renamed, task added, task done, note added, conflict resolved), staff ID, and `serverTime` or "Not sent".
- `initials(label)` as described above.
- Waiting count: the same list the Unplaced screen uses.

## 4. Type and polish

- **Font: Atkinson Hyperlegible** (Braille Institute; licence believed to be SIL Open Font License 1.1, NOT VERIFIED: confirm from the official release and copy its licence file when adding the fonts), regular and bold, as `.woff2` files under `apps/web/public/fonts/` with the licence text next to them; `@font-face` in `apps/web/src/styles/tokens.css`; `--font-sans` puts it first with today's system stack as fallback. Owner approved adding the font files (2026-12-22); it is an asset, not an npm package. The service worker precache must include the font files so the board works offline; the CSP (`font-src 'self'`) already allows them.
- Bolder numbers in the overview, more even spacing in tiles and cards, bay heading with fullness. Base size stays 18 px; text at least 16 px except tile meta and chips (at least 14 px); contrast at least 4.5:1; targets at least 48 px.

## 5. Testing

- **Unit:** each function in §3, including: conflict counts as occupied; `timeInBed` is `null` for an unconfirmed admit and follows a transfer; `recentActivity` orders by serverSeq even when client times disagree, and puts unsent items first marked "Not sent"; `initials` for one-, two- and three-word labels.
- **Browser (Chromium, Firefox, WebKit):** each overview toggle filters the right beds and clears on a second tap; "Waiting for a bed" opens Unplaced; "See all" opens My changes; the font is served from the app and the board renders with no network; existing specs updated where they used the old filter buttons (keep accessible names where possible); axe (A11Y-01) and keyboard (A11Y-02) still pass.
- README screenshots retaken (`WDB_SCREENSHOTS=1`).

## 6. Docs

design.md §10 (board screen, components, visual system: font), README screenshots, font licence file.

## Out of scope

New colours or a dark theme, the bed panel, server or sync changes, Part 2 (guided setup), new data the tablet does not already have.
