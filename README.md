# dbfreeze

Database snapshot CLI (`v1.0.1`) for **Prisma 7.10.1** (exact version pinned, not a range).
Export tables to NDJSON, commit them to local history, diff or check out snapshots,
and deploy to a target database: **structure** via `push`, **data** via `seed`.

> **Disclaimer:** This project is for personal use. The developer (`mdikifahriza`) is not responsible for any losses arising from the use of dbfreeze.

## Requirements

- Node >= 22.18 (loads the generated TypeScript Prisma client directly).
- `prisma` and `@prisma/client` pinned to exact version `7.10.1`.
- `prisma/schema.prisma` with a `prisma-client` generator and a string-literal `output` (optional `generatedFileExtension`, defaults to `ts`).
- `prisma.config.ts` (or `.mts` / `.cts` / `.js` / `.mjs` / `.cjs`) exporting `datasource.url`.
- Driver adapter matching your datasource provider: `@prisma/adapter-pg` (`postgresql`), `@prisma/adapter-mariadb` (`mysql`), or `@prisma/adapter-better-sqlite3` (`sqlite`). `dbfreeze init` offers to install it using your package manager (`npm`, `pnpm`, `yarn`, or `bun`).

## Structure

```
prisma/dbfreeze/            (all git-ignored)
  config.json               { "exclude": [] }   model names to skip
  data/                     <Model>.ndjson + _schema.prisma (schema at last export/migrate)
  history/<name>/           data/ (<Model>.ndjson.gz + _schema.prisma) + schema.prisma + migrations/ + meta.json
```

## Commands

| Command | Description |
|---|---|
| `dbfreeze` | Show a brief overview. |
| `dbfreeze help` (or `--help`, `-h`) | Show the full command reference. |
| `dbfreeze version` (or `--version`, `-v`) | Show the `dbfreeze` CLI version. |
| `dbfreeze init [-y\|--yes]` | Offer to install the matching driver adapter, create `config.json`, and add `prisma/dbfreeze/` to `.gitignore` (creating it if missing). |
| `dbfreeze info [tables...]` | Without args: run health checks (`schema.prisma`, generated client, `prisma.config.*`, adapter, `config.json`, DB connection & structure) plus table row counts (DB vs local) and `history/` summary. With model names: show DB vs local row counts for the selected models only (space- or comma-separated). |
| `dbfreeze export [tables...]` | Export all active models to `prisma/dbfreeze/data/<Model>.ndjson` and save `_schema.prisma`. With model names: partially re-export only the selected models (requires an existing matching `_schema.prisma`). |
| `dbfreeze commit <name>` | Save `data/` (with `*.ndjson` gzipped), `schema.prisma`, and `migrations/` into `history/<name>/`. Spaces are allowed (e.g. `dbfreeze commit safe point 1`). Allowed characters: letters, numbers, spaces, `.`, `_`, `-`. |
| `dbfreeze log` | List commits ordered by creation time. |
| `dbfreeze rm <name...> [-y\|--yes]` | Remove one or more specific commits from `history/`. |
| `dbfreeze rm -b <name> [-y\|--yes]` | Remove all commits older than `<name>` (`--before <name>`), keeping `<name>` and newer commits. |
| `dbfreeze rm -o [-y\|--yes]` | Remove all commits except the latest one (`--older`). |
| `dbfreeze diff [a] [b]` | No args: latest commit vs working state. One arg: commit `a` vs working state. Two args: commit `a` vs `b`. Flags: `--schema`, `--data`, `--stat`, `--tables a b`, `--limit N` (default `20`). Place `[a] [b]` before `--tables` or separate with `--`. |
| `dbfreeze checkout <name> [--force]` | Restore `data/`, `schema.prisma`, and `migrations/` to commit `<name>`. Does not touch the database. Rejects if uncommitted changes exist unless `--force` is passed. |
| `dbfreeze migrate <name>` | Validate ndjson compatibility, run `prisma migrate dev --create-only --name <name>`, then adjust ndjson files and `_schema.prisma` (spaces join with `_`). Does not touch the remote database. |
| `dbfreeze push` | Sync target database **structure** using `prisma migrate deploy`. |
| `dbfreeze push --reset [-y\|--yes]` | Run `prisma migrate reset --force`: delete all data in the target database and rebuild from `migrations/`. Useful after checking out an older commit. |
| `dbfreeze seed [tables...] [-y\|--yes]` | Validate ndjson, verify target structure matches `schema.prisma`, then truncate selected tables (or all tables) and insert rows from ndjson in a single transaction. |
| `dbfreeze seed [tables...] --check` | Validate ndjson files and print the FK insert order and deferred columns without connecting to or modifying the database. |
| `dbfreeze seed [tables...] --dry-run` | Connect to the target database, run the full seed inside a transaction, then always roll back (skips Postgres `setval` so nothing persists). |
| `dbfreeze reset [-y\|--yes]` | Empty `prisma/dbfreeze/data/` and restore `config.json` to `{ "exclude": [] }` (keeps `history/`, `.gitignore`, `schema.prisma`, `migrations/`, and the database). |
| `dbfreeze purge [-y\|--yes]` | Remove `prisma/dbfreeze/` and its `.gitignore` entry after confirmation (does not touch `schema.prisma`, `migrations/`, or the database). |

## Typical Workflow

```sh
dbfreeze init
dbfreeze export
dbfreeze commit initial

# edit prisma/schema.prisma
dbfreeze migrate add_phone
dbfreeze commit with-phone
dbfreeze push
dbfreeze seed --yes

# roll back to an older commit
dbfreeze checkout initial
dbfreeze push --reset --yes
dbfreeze seed --yes
```

## Notes

- Column renames are treated as drop + add.
- `migrate` rejects: new required columns without a computable static/DB default on non-empty tables (`uuid()`/`cuid()`/`dbgenerated()` are not computed), columns changed from optional to required when existing rows contain `null`, and unsupported type conversions (supported conversions: `Int` -> `BigInt`/`Float`/`Decimal`/`String`, `BigInt` -> `Decimal`/`String`, `Float` -> `Decimal`/`String`, `Decimal` -> `String`, `Boolean` -> `String`, `DateTime` -> `String`, `enum` -> `String`). Prisma's own migration rules also apply.
- Partial `seed` (`dbfreeze seed User ...`) rejects if another active model references a selected model, preventing accidental cascade deletes or FK constraint failures.
- Implicit many-to-many relations are not supported; use an explicit join model or add the model to `exclude` in `config.json`.
- Models containing `Unsupported(...)` columns must be added to `exclude` in `config.json`.
- Required self-relations and unbreakable required foreign-key cycles cannot be seeded (optional self-relations and optional cycle edges are handled by inserting `null` first and updating afterwards).
- The only raw SQL executed is `setval` for `autoincrement()` columns in PostgreSQL after seeding.
- `export` uses a `RepeatableRead` transaction on PostgreSQL and MySQL (SQLite runs sequentially; avoid concurrent writes on SQLite while exporting).
- `seed` warns when `_schema.prisma` has a different datasource `provider` than `schema.prisma`, validates scalar types, `enum` members, all `@unique` keys, and PostgreSQL null bytes (`\u0000`); `push` verifies `prisma/migrations/migration_lock.toml` matches `schema.prisma`.
- `history/` is the sole history store and is git-ignored. If deleted, commits cannot be recovered.
- Only `history/<name>/data/*.ndjson` snapshots are gzip-compressed (`.ndjson.gz`), with SHA-256 checksums recorded in `meta.json` and verified on `checkout`; working `prisma/dbfreeze/data/*.ndjson` files remain uncompressed. Older commits without checksums or compression remain readable by `diff` and `checkout`.
