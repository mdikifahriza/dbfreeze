# dbfreeze

Database snapshot CLI (`v2.0.0`) for **Prisma 7.10.1** (exact version pinned, not a range).
Export tables to NDJSON, commit them to local history, check out any snapshot, then rebuild the database from it:
**structure** via `push`, **data** via `seed`. Prisma Migrate is not used.

> **Disclaimer:** This project is for personal use. The developer (`mdikifahriza`) is not responsible for any losses arising from the use of dbfreeze.

> **Destructive commands run without confirmation:** `push` drops the database, `seed` truncates tables, `rm` and `purge` delete history.

## Requirements

- Node >= 22.18 (loads the generated TypeScript Prisma client directly).
- `prisma` and `@prisma/client` pinned to exact version `7.10.1`.
- `prisma/schema.prisma` with a `prisma-client` generator and a string-literal `output` (optional `generatedFileExtension`, defaults to `ts`).
- `prisma.config.ts` (or `.mts` / `.cts` / `.js` / `.mjs` / `.cjs`) exporting `datasource.url`.
- Driver adapter matching your provider: `@prisma/adapter-pg`, `@prisma/adapter-mariadb`, or `@prisma/adapter-better-sqlite3`. `dbfreeze init` offers to install it.

## Structure

```
prisma/dbfreeze/            (git-ignored)
  data/                     <Model>.ndjson + _schema.prisma (schema the ndjson was last shaped for)
  history/<name>/           data/<Model>.ndjson.gz + schema.prisma + meta.json
```

## Commands

| Command | Description |
|---|---|
| `dbfreeze` / `help` / `version` | Overview, full reference, version. |
| `dbfreeze init [-y]` | Install the driver adapter, create `prisma/dbfreeze/`, add it to `.gitignore`. |
| `dbfreeze info [tables...]` | Health checks and row counts (DB vs local). |
| `dbfreeze export` | Write every model to `data/<Model>.ndjson`. Replaces `data/`. |
| `dbfreeze export --tables A B` | Re-export only these models. Requires `schema.prisma` unchanged since the last export/migrate/commit. |
| `dbfreeze migrate` | Adjust ndjson to `schema.prisma`. Does not call Prisma or touch the database. |
| `dbfreeze commit <name>` | Check tables and columns, then save `schema.prisma` + ndjson. |
| `dbfreeze log` | List commits, oldest first. |
| `dbfreeze rm` | Remove all commits except the latest. |
| `dbfreeze rm <name>` | Remove all commits **before** `<name>`. `<name>` is kept. |
| `dbfreeze diff [a] [b]` | Compare commits or the working state. Flags: `--schema`, `--data`, `--stat`, `--tables a b`, `--limit N`. |
| `dbfreeze checkout <name> [--force]` | Restore `schema.prisma` and `data/` to a commit. Local files only. |
| `dbfreeze push` | `prisma db push --force-reset`, then `prisma generate`. All data is lost. |
| `dbfreeze seed` | Check like `-c`, truncate, insert. |
| `dbfreeze seed --tables A B` | Same, for these models only. Models that reference them must be listed too. |
| `dbfreeze seed -c` | Check that tables and columns match. No database access, values are not checked. |
| `dbfreeze purge` | Remove `prisma/dbfreeze/` **including history**, and its `.gitignore` line. |

## Workflow

```sh
dbfreeze init
dbfreeze export
dbfreeze commit initial

# edit prisma/schema.prisma
dbfreeze migrate
dbfreeze commit add-phone
dbfreeze push
dbfreeze seed

# go back
dbfreeze checkout initial
dbfreeze push
dbfreeze seed
```

## Behaviour to know

- A renamed column or model is treated as drop + add, so its data is discarded. `commit` before editing the schema.
- Run `export` **before** editing `schema.prisma`. Data written to the database after the export is lost on `push`.
- `export` overwrites local ndjson, including uncommitted manual edits.
- `seed` stops before truncating if tables/columns differ, or if the database structure differs from `schema.prisma`.
- Wrong values (type, `null`, enum, duplicate key, foreign key) surface during insert. `seed` then truncates the selected tables again and reports the problem. Seed is **not** one transaction: if the process is killed midway, tables stay partially filled. Run `seed` again.
- `history/` is the only history store and is git-ignored. Deleted commits cannot be recovered.
- `push` rebuilds only what `schema.prisma` describes. Hand-made triggers, views, functions and check constraints are not restored.
- Not supported: implicit many-to-many relations, `Unsupported(...)` columns, required self-relations, unbreakable required FK cycles.
- `migrate` type conversions: `Int` -> `BigInt`/`Float`/`Decimal`/`String`, `BigInt` -> `Decimal`/`String`, `Float` -> `Decimal`/`String`, `Decimal` -> `String`, `Boolean` -> `String`, `DateTime` -> `String`, `enum` -> `String`.

## Upgrading from 1.x

- Removed: `exclude` and `config.json`, `reset`, `rm -b` / `rm -o`, `push --reset`, `--yes` on `push`/`seed`, `seed --check` / `--dry-run`, positional table names on `export`/`seed`.
- Old commits can still be checked out. Their `migrations/` folder is ignored.
- `prisma/migrations/` and `prisma/dbfreeze/config.json` are no longer used and can be deleted by hand.

## Build

`npm run typecheck && npm run build`. The `build` script uses `rm` and `chmod`, so on Windows run it from Git Bash, or run `npx tsup`.

See [ERRORS.md](ERRORS.md) for error messages and fixes.
