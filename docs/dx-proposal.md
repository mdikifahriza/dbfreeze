# Developer Experience Improvement Proposal — `dbfreeze` (npm)

Status: **implemented** (commit `50f452f` + this follow-up) — see the notes below for the status of each item.
The discussion is based on the experience of the Gondowido production migration
(MySQL Railway → Neon PostgreSQL, 2026-11). Goal: **first success < 5 minutes**
for a new developer, without lowering safety.

---

## Problems raised

1. **The installation process is not self-sufficient** — the user has to know to run `dbfreeze init` themselves;
   there are no interactive "next steps". `init` exists, but it is minimal: it writes the config,
   does not offer an export/test run, and does not explain what each option means.
2. **Error messages are not actionable** — checksum failure on checkout, a table missing from the manifest, FK cycles,
   zero dates, DDL init — the user has to guess the next step.
3. **Documentation** — the README is long; there is no "3-step" quickstart; there is no example of a real
   MySQL→PostgreSQL flow.
6. **Distribution** — the npm version is installed, but there is no mutual-compat note with the Composer port
   (`prhatara/dbfreeze`) — users may be confused about which one to use in a Laravel project.

---

## Proposal (in priority order)

### P1 — Quickstart < 5 minutes — ✅ ADDRESSED

- [x] **A 3-step README Quickstart** at the top of the README + an invitation to "see `npx dbfreeze seed --dry-run`".
- [x] **`dbfreeze info`** (new) — prints the engine, data dir, detected tables + row counts.
- [x] **`dbfreeze doctor`** — checks the config, DB connection, writable dataDir; exit 0/1.

### P2 — Actionable error messages — ✅ ADDRESSED (partially)

- [x] `main().catch` prints the reason + a hint (`set DBFREEZE_DEBUG=1 for the stack trace`).
- [x] Messages inside the engine (seed/order/checksum/load) already carry an explicit fix step.
- [ ] Automatic mapping of the 8 error cases to a message + step (not yet split out into a `friendlyError` helper) —
  the current messages are actionable enough but do not have a dedicated test suite yet.

### P3 — Documentation & distribution

- [x] **Real examples in the repo**: `examples/inmem/demo.mjs` (self-contained, no DB) +
  `examples/live/mysql.sql` / `examples/live/postgres.sql` + `examples/laravel/`. `npm run demo`
  runs the demo.
- [x] **README "Choose a version"** — a table of when to use npm vs composer.

### P4 — Small polish

- [x] `dbfreeze doctor` (see P1).
- [x] `--tables` on `seed` — partial restore only for the requested tables; other tables are not touched.
- [ ] A live Laravel runner example (`npm run demo` inside the `examples/laravel/` folder) — not yet; it needs
  a real Laravel environment.

---

## Acceptance criteria (for the next release)

1. A new dev following the README → finishes `export` + `seed --dry-run` in < 5 minutes with a
   correct config without asking the team anything.
2. All the main errors (the 8 above) have a message + a fix step; the test suite covers these messages.
   → The engine messages are already actionable; `DBFREEZE_DEBUG=1` for the stack trace. There is no dedicated test for error mapping yet.
3. CI (GitHub Actions): unit + integration (pgsql/mysql services) green.
4. No regression in the snapshot format (NDJSON v2 backward compat).

---

## Deliberately NOT changed

- The NDJSON v2 snapshot format (already in use; breaking the format = all old snapshots become invalid).
- The transactional seed behavior (its strength is in the rollback — do not disturb it).
- `dbfreeze` remains a Node package; Composer parity is a separate project.

---

## Estimate

- P1 (README quickstart + `info`): ~1 day
- P2 (error mapping + tests): ~1/2 day
- P3–P4: ~1 day in total

**Total ±3.5 working days.** No dependency changes are needed; everything is internal to the package.
