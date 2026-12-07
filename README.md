# dbfreeze

Database snapshot (export/seed) for **Postgres and MySQL**, ORM-agnostic. Dumps every table to **NDJSON**
(one line = one row) and restores it back into the database in **a single transaction** with
integrity verification. The engine does not import Prisma/Drizzle/any driver — it only
talks through the `SnapshotAdapter` interface.

On top of snapshots, dbfreeze can keep a **tamper-evident change history** of your data
(`commit` / `rollback` / `verify` / `status`) and adjust snapshots when your Prisma schema changes
(`schema` / `migrate`). See [Data history](#data-history-commit-rollback-verify-status-catchup) and
[Schema changes and `migrate`](#schema-changes-and-migrate-prisma).

Intended uses:
1. Track DB contents during development (snapshots + per-commit history, restore at any time after testing scrambles the data).
2. AI can read the DB contents from files, without a DB connection.
3. Swap freely between ORMs / DB types.

## Quickstart (3 steps)

```bash
npm install dbfreeze pg                        # or mysql2
npx dbfreeze init                              # detect the engine, create the config
npx dbfreeze export                            # dump all tables
```

`npx dbfreeze seed --dry-run` is always safe — it only reads the DB (read-only). Nothing changes.

After that, take a look:

```bash
npx dbfreeze seed --dry-run                    # validate + show the plan without touching the DB
npx dbfreeze seed                              # restore — overwrites table contents
```

Other useful commands:

```bash
npx dbfreeze info                              # print the engine + table list + row counts
npx dbfreeze doctor                            # check the config, DB connection, and that dataDir is writable
npx dbfreeze push --check                      # test your edits of data/*.ndjson (rolled back, no effect)
npx dbfreeze push                              # apply your edits of data/*.ndjson + manifest automatically
npx dbfreeze reseal                            # bring manifest.json in sync with the files (no DB)
npx dbfreeze generate                          # (Prisma) write the table list + FK order from schema.prisma
```

Data history and Prisma schema helpers (`schema` and `migrate` need `tables` in the config; the rest also work in SQL mode):

```bash
npx dbfreeze commit -m "after seeding users"   # record what changed in the DB since the last snapshot
npx dbfreeze status                            # are the .ndjson files, the DB and the history in sync?
npx dbfreeze verify                            # check the hash chain of data-history/
npx dbfreeze rollback "after seeding users"    # return data to a history entry
npx dbfreeze catchup                           # finish a `commit --skip-snapshot`
npx dbfreeze schema [--apply]                  # adapt .ndjson files to a schema.prisma change
npx dbfreeze migrate -m add_phone              # prisma migrate + adapt data + history + verify
```

## Choose a version

Are you using a PHP/Laravel project or a JS project?

| Project | Use | Installation |
|---|---|---|
| Node.js / Prisma / Drizzle / JS framework | `dbfreeze` (this package) | `npm install dbfreeze pg` / `mysql2` |
| Laravel / PHP | `prhatara/dbfreeze` (Composer) | `composer require prhatara/dbfreeze` then `php artisan dbfreeze:install` |

Both write NDJSON v2 snapshots and are designed to be compatible with each other for the same tables. The Composer version is a Laravel-specific port and does not require Node on the server.

## SQL mode: no ORM, tables read from the DB

The source of truth is the database itself, not `schema.prisma` or ORM field names.
Snapshots use the real SQL table and column names (`created_at`, not `createdAt`), and one adapter
works for Prisma, Drizzle, Knex, or no ORM at all.

```ts
// dbfreeze.config.ts
import { defineConfig, createSqlAdapter, pgClient } from 'dbfreeze'   // or mysql2Client
import { Pool } from 'pg'

export default defineConfig({
  adapter: createSqlAdapter({ client: pgClient(new Pool({ connectionString: process.env.DATABASE_URL })) }),
  dataDir: './data',
  // leave tables empty = all tables, except migration tables (_prisma_migrations, knex_migrations, ...)
  exclude: ['audit_log'],
})
```

MySQL: `mysql2Client(mysql.createPool({ uri: process.env.DATABASE_URL, charset: 'utf8mb4' }))`.

What changes compared to ORM mode:

- **Introspection.** Tables, columns, types, PKs, FKs, and nullability are read from `information_schema`/`pg_catalog`.
  `dependsOn` and `deferredColumns` are computed automatically from the FK graph (Tarjan SCC, same as the Prisma path).
- **`_schema.json` and `SCHEMA.md`** are written in the snapshot folder, so an AI understands the data structure without a DB connection.
  `--no-doc` skips `SCHEMA.md`.
- **Canonical types.** Values are read and written according to the column type in the DB: `int`, `bigint`, `decimal` (string),
  `float`, `bool`, `text`, `uuid`, `enum`, `datetime` (ISO-8601 UTC), `date`, `time`, `json`, `bytes` (base64),
  `bit` (a `0`/`1` string), `array` (pg literal `{…}`). Durations (`interval`), `inet`/`cidr`/`macaddr`, and
  `tsvector`/`tsquery` are stored as literal text. `money` is read as `numeric` (the currency symbol
  is dropped, the value keeps full precision). `tinyint(1)` is read as bool, and the date
  `0000-00-00` becomes `NULL` with a warning. `datetime`/`timestamp` without a time zone are treated as UTC.
  A snapshot from MySQL can be seeded into Postgres and vice versa.
  Postgres arrays are stored as a `q::text` literal (e.g. `{1,2,3}`) — a same-engine roundtrip is accurate,
  including precision; MySQL has no array type (cross-engine does not apply to that column).
  Ordinary (non-array) values can still cross engines as before.
- **Consistent export.** All tables are read inside one read-only transaction (Postgres `REPEATABLE READ READ ONLY`,
  MySQL `WITH CONSISTENT SNAPSHOT`), so it is safe even while the application keeps writing.
- **Streaming.** Tables with a PK are read in batches (`batchSize`, default 5000, keyset pagination) and written straight
  to disk, so memory does not depend on table size. Row order = the primary key order in the DB.
- **Partial export.** `npx dbfreeze export --tables users,posts` rewrites only those tables; the files and manifest entries
  of other tables are left alone. Requires a previous full snapshot.
- **Seed without `tables`.** The tables to restore = the contents of `manifest.json`; the insert order and deferred FKs are computed from the
  target DB. A table in the manifest that does not exist in the target DB makes seed abort before the DB is touched.
- **Generated columns** are skipped on export. **Postgres `GENERATED ALWAYS AS IDENTITY`** columns are inserted with
  `OVERRIDING SYSTEM VALUE`. Types that are not supported yet (geometry, and other exotic Postgres types such as enum/composite arrays parsed by the driver) cause the table to be rejected
  with a clear message; leave it out with `exclude`.

### Cross-engine type mapping (MySQL ↔ Postgres)

Each column is mapped to a canonical type on export and written back to the target engine's native type on seed.
The table below shows what each engine's types become in the snapshot.

| Canonical type | MySQL source types | Postgres source types |
|---|---|---|
| `int` | `tinyint` (non-bool), `smallint`, `mediumint`, `int`, `year` | `smallint`, `integer` |
| `bigint` | `bigint` | `bigint` |
| `decimal` | `decimal` | `numeric`, `money` |
| `float` | `float`, `double` | `real`, `double precision` |
| `bool` | `tinyint(1)` | `boolean` |
| `text` | `char`, `varchar`, `tinytext`, `text`, `mediumtext`, `longtext`, `set` | `character varying`, `character`, `text`, `interval`, `macaddr`, `inet`, `cidr`, `tsvector`, `tsquery` |
| `uuid` | _(no native type)_ | `uuid` |
| `enum` | `enum` | user-defined enum (`USER-DEFINED`) |
| `datetime` | `datetime`, `timestamp` | `timestamp`, `timestamp with time zone` |
| `date` | `date` | `date` |
| `time` | `time` | `time without time zone` |
| `json` | `json` | `json`, `jsonb` |
| `bytes` | `binary`, `varbinary`, `tinyblob`, `blob`, `mediumblob`, `longblob` | `bytea` |
| `bit` | `bit` | `bit`, `bit varying` |
| `array` | _(no native type — same-engine only)_ | `ARRAY` |

**Things to check before a cross-engine migration:**

- **`uuid`** — Postgres `uuid` becomes canonical `uuid`; MySQL has no native equivalent. The target MySQL column must be `varchar(36)` or `char(36)` and the schema must be created before seeding.
- **`array`** — Postgres arrays are stored as a text literal (`{1,2,3}`). MySQL has no array type, so these columns cannot cross engines; use `exclude` to skip them.
- **`enum`** — The enum definition is not carried in the snapshot; the type must already exist in the target DB before seeding.
- **`tinyint(1)` vs `boolean`** — MySQL `tinyint(1)` is exported as `bool` (`true`/`false`). When seeding into Postgres the target column must be `boolean`, not `smallint`.
- **`timestamp with time zone`** — Exported as UTC (`AT TIME ZONE 'UTC'`). The target column does not need to be timezone-aware, but values will always land in UTC.
- **`money`** — Exported as `numeric` text; the currency symbol is dropped and full precision is kept.
- **`0000-00-00` (MySQL zero date)** — Replaced with `NULL` on export with a warning; the column must be nullable in the target schema.



## For AI agents

- To understand the data, read `SCHEMA.md` and the `*.ndjson` files in `dataDir` (the output of `export`). No DB connection is needed, and there is no need to run `seed`.
- `seed` **overwrites** the table contents in the DB pointed to by `DATABASE_URL`. Run `seed --dry-run` first and do not run `seed` without the user's explicit approval.
- You may change data by editing `*.ndjson` directly, **as long as** it is applied through `push` (see [Editing data through files](#editing-data-through-files-push)). Do not touch `manifest.json`: `push` takes care of it.
- The order is: `export` (+ commit) → edit `*.ndjson` → `push --check` → `push`. Do not run `export` after editing files, because `export` rewrites the files from the DB contents and discards your edits.
- `push` overwrites the table contents in the DB just like `seed`: run `push` (without `--check`) only with the user's explicit approval.
- Do not commit snapshots containing sensitive data.
- `commit`, `catchup`, `rollback`, `schema` and `migrate` also change data/files. Run them only when the user asks, and never edit `data-history/` by hand (`verify` detects it). `status`, `verify`, `info` and `doctor` are read-only.

The snapshot format goes up to **version 2**. Version 1 (v0.2) and the v0.1 `.json` can still be read on seed.

## Snapshot format

```
data/
  manifest.json          # row count, sha256, column types and dbState per table (+ `pending` after commit --skip-snapshot)
  users.ndjson           # one row per line, sorted by id
  posts.ndjson
  _schema.json           # DB structure (SQL mode)
  SCHEMA.md              # the same, readable by humans/AI (SQL mode, skipped by --no-doc)
  .gitattributes         # keeps LF line endings so checksums stay stable
  .schema-prisma.json    # baseline for `schema` / `migrate` (Prisma)
  down/                  # values dropped by `schema --apply` / `migrate`
  data-history/          # one folder per `commit`: meta.json + ops.ndjson
```

- Sorted by `id` (numeric for numbers) → `git diff` shows only the rows that actually changed.
- Values that plain JSON cannot carry are written explicitly, with no guessing on read:

  | Type | Form in the file |
  |---|---|
  | Date | `{"$date":"2026-01-01T00:00:00.000Z"}` |
  | BigInt | `{"$bigint":"9007199254740993"}` |
  | Decimal | `{"$decimal":"12.50"}` (string, never goes through a float) |
  | Bytes | `{"$bytes":"<base64>"}` |
  | Json containing a `$...` key | `{"$json": ...}` (escaped) |

  An ordinary string that happens to look like a date stays a string. `NULL` and `""` are told apart.
- Old `.json` snapshots (version 0.1) can still be read on seed (without checksum verification). Re-export to migrate to `.ndjson`.

## Seed safety

Because seed deletes table contents, its order of operations is defensive:

1. **The snapshot is verified first** (checksum + row count from `manifest.json`) before the DB is touched. A corrupted/missing file → abort, the DB stays intact.
2. **TRUNCATE + all INSERTs + FK patches + the row count check run in a single transaction.** A failure anywhere → rollback, the old data stays.
3. **The insert order is automatic**, parents → children from `dependsOn` (the output of `generate`), independent of the order in the config.
4. **No `CASCADE`.** An unlisted table that still has an FK to an emptied table makes seed fail + roll back, instead of being silently deleted along with it.
5. **Sequences/auto-increment are synchronized** after commit (Postgres: `setval` to `MAX+1`; MySQL: `AUTO_INCREMENT`).
6. **Inserts are split automatically** to fit the driver's parameter limit, so wide tables do not error.
7. The Prisma transaction timeout is raised (dbfreeze default: 10 minutes; Prisma's default is only 5 seconds).
8. `npx dbfreeze seed --dry-run`: validate the snapshot and see the plan without touching the DB.

> Seed **overwrites** the table contents in the target DB, including remote DBs. dbfreeze only goes into a DB when its `DATABASE_URL` is detected — for remote connections, the tool prints `Target: host=... database=...` before touching anything. Always run `seed --dry-run` first as the first step.

Notes per engine:
- **Postgres:** `TRUNCATE ... RESTART IDENTITY` (transactional).
- **MySQL:** TRUNCATE is DDL (implicit commit, which breaks rollback), so `DELETE` is used, children first. If your tables have circular FKs, use `createMysqlTruncate({ ignoreForeignKeys: true })` — the consequence is that unlisted dependent tables are not detected.
- **SQLite:** `DELETE` + `PRAGMA defer_foreign_keys` (FKs are checked at COMMIT). Prisma needs version ≥ 5.12 for `createMany`.

## Editing data through files (`push`)

To change data, just edit `data/*.ndjson`. One line = one complete JSON object (no pretty-printing); the tagged value
format (`$date`, `$bigint`, `$decimal`, `$bytes`, `$json`) is the same as the output of `export`.

```bash
npx dbfreeze export && git commit -am "checkpoint"   # 1. save the current DB state
# 2. edit data/users.ndjson (change / add / delete lines)
npx dbfreeze push --check                              # 3. test: everything runs on the DB and is then rolled back
npx dbfreeze push                                      # 4. apply; manifest.json follows automatically
git diff data/                                         # 5. review the changes line by line, then commit
```

Rollback = `git revert <commit>` then `npx dbfreeze push`.

What `push` does:

1. Reads the files **without** comparing the manifest checksum (the files were edited on purpose), but checks every line and reports
   it with its line number: columns that do not exist in the table, `null` in a NOT NULL column, duplicate primary keys. A missing file is an error.
2. In **a single transaction**: refuses if the DB contents changed since the last `export`/`push`, then TRUNCATE + INSERT + FK patches +
   the row count check. A failure anywhere → rollback, the DB and `manifest.json` stay intact.
3. **After commit**: `manifest.json` is recomputed (`rows`, `sha256`, `columns`, `dbState`), so `seed` accepts those files again.

Options: `--check` (always roll back), `--tables a,b` (only those tables), `--force` (skip the safeguard below).

**The "DB changed" safeguard.** `export` and `push` record `dbState` (a hash of the DB contents, independent of row order) in the manifest. If the DB
now differs from that record, there is data that was never exported and `push` would delete it, so `push` stops.
The same applies to an old manifest without `dbState` (run `export` once first) and to new tables whose DB table already
has rows.

`npx dbfreeze reseal [--tables a,b]` only brings `manifest.json` in sync with the files (no DB), so a normal `seed` accepts
hand-made edits. `reseal` does not change `dbState`, so the safeguard still applies.

`export` and `init` create `data/.gitattributes` (`*.ndjson text eol=lf`) if it does not exist yet, so git does not change line endings
and break the checksum after a `pull` on Windows.

Insert note: rows are grouped by the columns they write. A column that is not written in a row is **not** filled with
`NULL`; the DB uses its default value. Columns that exist in other rows are no longer silently dropped.

## Data history (`commit`, `rollback`, `verify`, `status`, `catchup`)

A snapshot answers "what is in the DB now". The history answers "what changed, and when".

```bash
npx dbfreeze export                          # 1. baseline snapshot (data/*.ndjson + manifest.json)
# ... the app / your tests change the DB ...
npx dbfreeze commit -m "after signup test"   # 2. diff DB vs data/*.ndjson, record the operations, refresh the snapshot
npx dbfreeze status                          # 3. everything in sync?
npx dbfreeze rollback "after signup test"    # 4. go back to that entry
```

| Command | What it does |
|---|---|
| `commit -m <name>` | Compares the current DB with the last snapshot in `data/` and writes every `insert` / `update` / `delete` to `data-history/<timestamp>_<slug>/` (`meta.json` + `ops.ndjson`), then rewrites `data/*.ndjson` + `manifest.json`. Writes nothing if nothing changed. |
| `commit -m <name> --skip-snapshot` | Records the history entry only, leaves the `.ndjson` files alone and marks `manifest.json` as `pending`. Finish it with `catchup`. |
| `catchup` | Writes `.ndjson` from the DB, refreshes the manifest hashes and clears the `pending` flag. Does nothing when nothing is pending. |
| `rollback <name>` (or `-m <name>`) | Returns the data to the state *after* entry `<name>` by reversing the operations of every later entry (`insert` → delete, `update` → previous values, `delete` → re-insert). Entries after the target are reported, and the DB tables and `.ndjson` files are rewritten to the target state. |
| `verify` | Checks the hash chain of `data-history/`: every entry's hash must match its content and its `parent`, so a tampered, deleted or inserted-in-the-middle entry is detected. Exit code 1 on problems. |
| `status` | Checks that `manifest.json` exists, each `.ndjson` matches its manifest checksum, the DB matches the recorded `dbState`, the history chain is valid, and there are no `pending` changes. Exit code 1 when something is out of sync. |

Details:

- Entry names are the `-m` text; the directory is `<YYYYMMDDTHHMMSS>_<slug>` (slug = lowercase `a-z0-9_`, max 60 chars). `rollback` looks entries up by the exact name you gave to `-m`.
- Each `meta.json` holds `name`, `timestamp`, `parent` (hash of the previous entry), `hash`, and a per-table `summary` of insert/update/delete counts. `migrate` also stores `prismaMigration`.
- Rows are matched by primary key (from the DB structure, also for tables without an `id` column), falling back to `id`.
- Works with or without `tables` in the config: without it, tables and FK order are read from the database (SQL mode).
- `rollback` rewrites the tables in **one write transaction** in FK-safe order, so a failure leaves the DB untouched, and refreshes `dbState` so `status` is in sync afterwards.
- Entry timestamps are strictly increasing: two commits in the same second get consecutive seconds, so the chain order never depends on the name.
- `data-history/` is plain text meant to be committed to git together with `data/`. Never edit it by hand: `verify` will fail.

## Schema changes and `migrate` (Prisma)

When `schema.prisma` changes, existing snapshot files no longer match the new columns.
`schema` and `migrate` adapt the `.ndjson` files for you.

```bash
npx dbfreeze schema                  # dry-run: show detected changes and anything blocked
npx dbfreeze schema --apply          # rewrite data/*.ndjson for the change (default --schema prisma/schema.prisma)
npx dbfreeze migrate -m add_phone    # the full flow below
```

`schema` keeps a baseline of the last parsed schema in `data/.schema-prisma.json`. The first run only stores that baseline.
After that it diffs it against the current `schema.prisma`:

| Change | Handling |
|---|---|
| Column added | Filled with its default, or `null` when nullable. **Blocked** when it is `NOT NULL` without a default and the table has rows. |
| Column removed | Removed from the `.ndjson` rows. Removed values are saved to `data/down/<table>.ndjson`. |
| Column renamed | Detected as removed + added column with the same type and nullability; the value is moved. |
| Type changed | Converted only for clear conversions (`Int`↔`BigInt`/`Float`/`Decimal`, `String`→`DateTime`, …). Anything else is **blocked**. |
| Nullability / default changed | Accepted. |
| Table added / removed | **Blocked.** Run `prisma migrate` first, then `npx dbfreeze export` to refresh the snapshot. |

`migrate -m <name>` runs these steps in order:

1. Checks the history chain (`verify`).
2. Runs `prisma migrate dev --create-only --name <name>`.
3. Adapts the `.ndjson` files to the schema change (same rules as `schema --apply`; blocked changes abort).
4. Writes a history entry (`commit`, without overwriting the adapted `.ndjson`).
5. Runs `prisma migrate dev` to apply the migration.
6. Compares the database against the `.ndjson` files for every table (**M5**, row-set hash on both sides); a mismatch aborts with an error.

`schema` and `migrate` need `tables` in the config (`npx dbfreeze generate`) and the `prisma` CLI in the project.
The schema reader is a lightweight regex parser, so keep `schema.prisma` in the standard format (`prisma format`).

## Install

```bash
npm install dbfreeze pg          # Postgres (or: mysql2 for MySQL/MariaDB)
npx dbfreeze init                # create dbfreeze.config.*
npx dbfreeze export
```

This package is dual-format: `import { ... } from 'dbfreeze'` (ESM) and `require('dbfreeze')` (CommonJS) both work,
with TypeScript types included. Requires Node >= 18.

### `npx dbfreeze init`

Creates an initial config so you do not have to write it from scratch:

```bash
npx dbfreeze init                       # the engine is guessed from the driver (pg/mysql2) or DATABASE_URL
npx dbfreeze init --db mysql --dir ./snapshot
npx dbfreeze init --force               # overwrite an existing config
```

- Writes `dbfreeze.config.ts` if the project uses TypeScript/tsx, otherwise `dbfreeze.config.cjs` (no tsx needed).
- Creates `<dataDir>/.gitattributes` (LF line endings for `*.ndjson`, `manifest.json`, `_schema.json`).
- Adds `<dataDir>/` to the root `.gitignore`, so snapshots are **untracked by default** (they contain real data).
  To track snapshots and history in git, remove that line from `.gitignore` — only do that for data that is safe to commit.
- Warns if the driver, `tsx`, or `DATABASE_URL` is missing.
- The CLI reads `.env` and `.env.local` automatically (Node >= 20.12); variables that already exist in the environment are not overwritten.

### Installing from other sources

```bash
npm install git+https://github.com/your-username/dbfreeze.git
npm install ./dbfreeze-1.0.0.tgz      # output of `npm pack`
```

## Using it as a CLI

### 1. (Prisma) Generate the table list from the schema

```bash
npx dbfreeze generate
npx dbfreeze generate --schema path/to/schema.prisma --out dbfreeze.tables.generated.ts
```

Writes `tables` (with `dependsOn` for FK order) and `deferredColumns` (optional FKs that are part of a cycle, deferred on insert and then patched). Cycle detection uses Tarjan SCC. A warning only appears if a cycle **still** cannot be broken after all optional FKs are deferred (all NOT NULL). The reader is a lightweight regex, so the schema must be in the standard format (`prisma format`).

### 2. `dbfreeze.config.ts` in the project root

```ts
import { defineConfig, createPrismaAdapter } from 'dbfreeze'
import { PrismaClient } from '@prisma/client'
import { tables, deferredColumns } from './dbfreeze.tables.generated'

const prisma = new PrismaClient()

export default defineConfig({
  adapter: createPrismaAdapter({ prisma }),   // Postgres by default; change truncateStrategy for MySQL/SQLite
  tables,
  dataDir: './prisma/data',
  deferredColumns,
})
```

A `.ts` config needs `tsx` installed in the project (`npm i -D tsx`).

### 3. Run

```bash
npx dbfreeze export                # dump all tables; --tables users,posts for partial; --no-doc skips SCHEMA.md
npx dbfreeze info                  # print the engine + row count per table without dumping
npx dbfreeze doctor                # check the config + DB connection + that dataDir is writable
npx dbfreeze seed --dry-run        # validate the snapshot without touching the DB
npx dbfreeze seed                  # restore (overwrites table contents)
npx dbfreeze seed --tables users,posts   # partial restore — other tables are not touched at all
```

Miscellaneous:
- `--dry-run` only validates the snapshot (read-only).
- `DBFREEZE_DEBUG=1` → print the stack trace on error.

## Via code

Everything the CLI does is exported: `exportSnapshot`, `seedFromSnapshot`, `pushFromFiles`, `resealManifest`,
`commitData`, `catchup`, `rollbackData`, `verifyHistory`, `readHistoryEntries`, `checkStatus` / `formatStatus`,
`diffSchemas` / `planSchemaChange` / `applySchemaChange` / `updateSnapshotAfterSchemaChange`, `runMigrate`, `runInit`.

```ts
import { createPrismaAdapter, exportSnapshot, seedFromSnapshot } from 'dbfreeze'

const adapter = createPrismaAdapter({ prisma })
const tables = [
  { key: 'user', file: 'users' },
  { key: 'post', file: 'posts', dependsOn: ['users'] },
]

await exportSnapshot({ adapter, tables, dataDir: './prisma/data' })
await seedFromSnapshot({ adapter, tables, dataDir: './prisma/data', deferredColumns: { users: ['photoId'] } })
```

If the real SQL table name differs from the delegate (`@@map`), set `resolveTableName` on the adapter.

## Drizzle

```ts
import { createDrizzleAdapter, mysqlTruncate } from 'dbfreeze'
createDrizzleAdapter({ db, schema })                                   // Postgres
createDrizzleAdapter({ db, schema, truncateStrategy: mysqlTruncate })  // MySQL
```

Available: `postgresTruncate`, `mysqlTruncate` / `createMysqlTruncate(opts)`, `sqliteTruncate`.

## Adding another ORM

Implement `SnapshotAdapter` (see `src/types.ts`): `findMany`, `insertMany`, `update`, `truncateAll`, `transaction` — plus `count` and `resetSequences` (optional but recommended).

## Known limitations

- **ORM mode** (Prisma/Drizzle adapter): column names in the snapshot are ORM field names, `findMany` loads a whole table into memory, the PK is assumed to be `id` for deferred FKs, and export is not consistent across tables. Use SQL mode to avoid all of that.
- **SQL mode:** only Postgres and MySQL/MariaDB. The schema (tables, enums, types) in the target DB must already be created through migrations; a snapshot contains data only. Tables with a PK are ordered by the DB collation, so row order can differ between engines.
- **Types not supported yet:** `geometry`/`geography` (PostGIS and MySQL alike) and exotic Postgres types whose driver cannot hand them over as text (e.g. arrays of composite types) cause the table to be rejected with a clear message; leave it out with `exclude`. Postgres arrays are only supported same-engine.
- **No cross-engine arrays**: a Postgres `array` column is written as a text literal in the snapshot; MySQL has no equivalent array type.
- **MySQL:** tables with circular FKs or self-references fail on `DELETE` during seed unless you use `createMysqlTruncate({ ignoreForeignKeys: true })`.
- **`schema` and `migrate`** need `tables` in the config and only understand Prisma (`schema.prisma`) and `prisma migrate dev`.
- **`rollback`** replaces the contents of all tracked tables with the target state: use it on a development database.
- **Redaction is not included.** Snapshots hold real values; keep sensitive columns out with `exclude` or keep `data/` untracked.
- Messages printed by the history/schema/migrate commands are partly in Indonesian.
- The DB structure is cached per adapter instance; create a new adapter after running migrations.
- ⚠️ The snapshot contents are **real data**. Do not commit them to a repo they should not be in.

## Test

```bash
npm test          # node:test via tsx (the test suite lives in the development repo, not in the published package)
npm run typecheck
```
