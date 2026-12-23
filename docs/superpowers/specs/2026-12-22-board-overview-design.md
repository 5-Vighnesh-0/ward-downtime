# Board overview and richer bed tiles

Date: 2026-12-22. Status: approved in a brainstorm with mockups (`.superpowers/brainstorm/1176085-1797973346/`). Requirements: FR-1 (show every bed with occupant, status and sync state), FR-10 (pending visibly differs), FR-15 (tasks and notes), FR-16 (branding), NFR-A11y.

## Why

The owner finds the board plain: mostly white and grey, flat tiles with only a bed number and a name, no summary of the ward, and basic type. The owner chose direction **A, "calm, but with information"**: keep the Clinical calm look from `2026-11-18-board-redesign-and-easy-setup-design.md` §1.1 and add information and polish, not a new style.

## Owner decisions, 2026-12-22 (after the first draft)

- The recent activity button is labelled "My changes", not "See all": that screen lists only this tablet's changes.
- A bed with an unsent move or discharge counts as full until the ward server confirms the change.
- Refused changes are not shown in recent activity.

Review fixes, 2026-12-23: an unsent "Keep neither" shows its own tile state and also counts as full; recent activity leaves out changes that did not apply.

## Locked decisions this does not touch

Event log, server ordering, one patient per bed, human conflict resolution, no CRDT, no last-write-wins, ordering never from client clocks. Fixed safety colours: conflict red, "not sent" amber, empty grey dashed outline; every status is a word plus a shape, never colour alone. No server, API, database or event changes.

## 1. Overview row

A row of cards above the bays on the Board screen. It replaces today's counts row of filter buttons (`countLabel` buttons in `apps/web/src/screens/Board.tsx`). The layout follows its own width, not the window's, because the side rail and an open bed panel take space:
- under 240 px: one column
- 240 to 639 px: two columns
- 640 to 799 px: how full, free beds and waiting in one row, needs attention under them, recent activity below
- 800 to 959 px: the same, but with recent activity on the right, beside both rows
- from 960 px: one row

The reading order is the same at every width: how full, free beds, waiting, needs attention, recent activity.

| Card | Shows | Tap |
|---|---|---|
| How full | "50% full · 6 of 12" and a fullness bar in the accent colour | none (not a button) |
| Free beds | "6 free beds" | toggles the Empty filter |
| Waiting for a bed | "1 waiting" ("No one waiting" at 0) | opens the Unplaced screen |
| Needs attention | "2 late tasks" (amber), "1 conflict" (red), "1 not sent" (amber); each line only when its count is above 0, except that the active filter's button stays at 0 so it can be cleared; "Nothing needs attention" when there is no line to show | each line is its own toggle: late tasks → beds with a late task, conflict → Conflict filter, not sent → Pending filter |
| Recent activity | the 3 newest changes, e.g. "Bed 2 · Maxine W. admitted · 10 min · S-0903"; unsent ones end "· Not sent" instead of a time; "No changes yet" when empty | "My changes" opens the My changes screen |

- The Occupied filter goes away (occupied = not free); the Empty, Conflict and Pending filters stay, now reached through the cards; a new "late tasks" filter is added.
- Filters keep today's behaviour: one active at a time, tapping the active one again clears it, `aria-pressed` on toggles, "No beds match this filter." when none match.
- Every card number has a text label next to it, so screen readers read "6 free beds", not "6".

## 2. Bed tiles

Each occupied tile shows, in this order:
1. Bed number, large, in the accent colour (as today).
2. An initials circle (first letters of the first two words of the patient label, upper case; one letter when the label is one word), then the patient label. The circle is `aria-hidden`; the name is the accessible text.
3. One meta line: "In bed 3 h" (or "In bed under 1 min", "In bed 25 min", "In bed 2 d") and "1 note" / "2 notes" when there are notes.
4. A task chip "2 tasks · 1 late" (amber when anything is late, neutral otherwise), only when the bed has open tasks.

Empty tiles: dashed outline, bed number, "Empty · ready". Conflict and not-sent tiles keep today's outline, colour and words. Bay headings add how full the bay is: "Bay A · 4 of 6 full". The tile's accessible name (today's `cardName`) contains the tile's visible words, in the order shown, as one unbroken run (WCAG 2.5.3). With notes N (", 1 note") and tasks T (", 2 tasks, 1 late"), each only when present:
- Empty: "Bed 4, empty, ready" N T
- Occupied, confirmed: "Bed 4, Rowan Ashby, in bed 3 h" N T ", confirmed"
- Occupied, not sent: "Bed 4, Rowan Ashby" (", in bed 3 h" when known) N ", not sent" T ", not yet confirmed by ward server"
- Conflict: "Bed 4, conflict: 2 patients" N T ", charge nurse must choose"
- Move or discharge not sent: "Bed 4, Rowan Ashby" N ", not sent" T ": move or discharge"
- Conflict emptied by an unsent change, e.g. "Keep neither" (`conflictOut`: dashed amber border, "Conflict" and "Not sent"; the Pending filter matches it, Empty and Conflict do not): "Bed 4, conflict" N ", not sent" T ": waiting for ward server"

## 3. Where the numbers come from (all on the tablet, offline)

New pure functions in `apps/web/src/ui/bedState.ts`, unit-tested:
- `occupancy(view, confirmed = view)` → `{ occupied, total, free, percent }` (beds in conflict count as occupied, and so do beds that an unsent change would empty: a move, a discharge or "Keep neither").
- `lateTaskBeds(view, now)` → bed IDs with a late open task (uses the existing `taskSummary`).
- Time in bed: `engine.serverTimes(seqs)` (in `apps/web/src/sync/engine.ts`) reads the `serverTime` of the **confirmed** ledger entries that put the current patients in their beds (`placedAtSeq`: ADMIT, TRANSFER, or a conflict resolution keeping them). `timeInBedMs(placedServerTime, now, clockOffsetMs)` gives the age, on the tablet clock corrected by the known server clock offset (SEC-28 header), or `null` without a server time. `inBedText(bedId, state, confirmed, times, now, clockOffsetMs)` gives the words ("under 1 min", "3 h"), or `undefined` when that change is not confirmed yet (the tile then shows "Not sent" as today). Display only.
- `recentActivity(ledger, outbox, limit)` → newest first: unsent outbox items first (newest queued first), then confirmed ledger entries by **descending serverSeq**, never by client time. Refused outbox items are left out, and so are confirmed entries that did not apply (outcome invalid or no effect; `engine.recentEntries` skips them before its limit). Each item: bed label, short patient label ("Maxine W."), a plain verb (admitted, moved, discharged, renamed, task added, task done, note added, conflict resolved), staff ID, and `serverTime` or "Not sent".
- `initials(label)` as described above.
- Waiting count: the same list the Unplaced screen uses.

## 4. Type and polish

- **Font: Atkinson Hyperlegible** (Braille Institute; SIL Open Font License 1.1, verified 2026-12-22 from `OFL.txt` in the [official repository](https://github.com/googlefonts/atkinson-hyperlegible/tree/1cb311624b2ddf88e9e37873999d165a8cd28b46) at commit `1cb311624b2ddf88e9e37873999d165a8cd28b46`), regular and bold, as `.woff2` files under `apps/web/public/fonts/` with the licence text next to them; `@font-face` in `apps/web/src/styles/tokens.css`; `--font-sans` puts it first with today's system stack as fallback. Owner approved adding the font files (2026-12-22); it is an asset, not an npm package. The service worker precache must include the font files so the board works offline; the CSP (`font-src 'self'`) already allows them.
- Bolder numbers in the overview, more even spacing in tiles and cards, bay heading with fullness. Base size stays 18 px; text at least 16 px except tile meta and chips (at least 14 px); contrast at least 4.5:1; targets at least 48 px.

## 5. Testing

- **Unit:** each function in §3, including: conflict counts as occupied, and so does an unsent move or discharge; `inBedText` is `undefined` for an unconfirmed admit and follows a transfer; `recentActivity` orders by serverSeq even when client times disagree, and puts unsent items first marked "Not sent", and leaves out refused ones; `initials` for one-, two- and three-word labels.
- **Browser (Chromium, Firefox, WebKit):** each overview toggle filters the right beds and clears on a second tap; "Waiting for a bed" opens Unplaced; "My changes" in the recent activity card opens the My changes screen; the font is served from the app and the board renders with no network; existing specs updated where they used the old filter buttons (keep accessible names where possible); axe (A11Y-01) and keyboard (A11Y-02) still pass.
- README screenshots retaken (`WDB_SCREENSHOTS=1`).

## 6. Docs

design.md §10 (board screen, components, visual system: font), README screenshots, font licence file.

## Out of scope

New colours or a dark theme, the bed panel, server or sync changes, Part 2 (guided setup), new data the tablet does not already have.
