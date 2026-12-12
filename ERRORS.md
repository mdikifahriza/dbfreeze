# dbfreeze errors

Every error is printed as `Error: ...` and exits with code 1. `<...>` marks a variable part.

## Command line

| Message | Fix |
|---|---|
| `Unknown command: <cmd>` | See `dbfreeze help`. |
| `Unknown flag: <flag>` / `Unknown flag for <cmd>: --<flag>` | Remove it. `--yes` no longer exists on `push` and `seed`. |
| `Unexpected argument(s) for <cmd>: <args>` | For `export`/`seed`, use `--tables A B`. |
| `Flag <flag> requires a value` | Give a value after the flag. |
| `--limit must be an integer >= 0` | Fix the `diff --limit` value. |

## Project setup

| Message | Fix |
|---|---|
| `prisma/schema.prisma not found` | Run from the project root. |
| `datasource not found in schema.prisma` | Add a `datasource` block. |
| `Provider "<p>" is not supported` | Use `postgresql`, `mysql`, or `sqlite`. |
| `Unrecognized line in model <M>` / `Unknown type "<T>" on <M>.<f>` / `Incomplete attribute <a>` | Fix that line in `schema.prisma`. |
| `schema.prisma must have a generator ...` / `... must have output set to a string literal` | Add `generator client { provider = "prisma-client" output = "..." }`. |
| `<file> does not exist. Run \`npx prisma generate\`` | Run `npx prisma generate`. |
| `prisma.config.* not found at the project root` | Create `prisma.config.ts`. |
| `<file>: datasource.url could not be read as a string` | Check the env variable used by `datasource.url`. |
| `<adapter> is not installed` / `Failed to install <adapter>` | Run `dbfreeze init`, or install the adapter at version 7.10.1 yourself. |

## Models

| Message | Fix |
|---|---|
| `Model <M> has an Unsupported(...) column` | Change the column type. |
| `Implicit many-to-many relation ... is not supported` | Use an explicit join model. |
| `Required self-relation <M>.<f> cannot be seeded` | Make the relation optional. |
| `Required FK cycle cannot be ordered` | Make one relation in the cycle optional. |
| `Model <M> has deferred FK column(s) ... requires an @id or @unique` | Add `@id` or `@unique`. |
| `Model <M> has no @id/@unique` | Add `@id` or `@unique`. |
| `Model "<M>" does not exist` | Check the spelling. Names are case-sensitive. |

## ndjson and export

| Message | Fix |
|---|---|
| `No data yet. Run \`dbfreeze export\` first` | Run `dbfreeze export`. |
| `ndjson does not match schema.prisma:` | Followed by the lines below. Run `dbfreeze migrate` or edit the ndjson. |
| `<M>.ndjson: no such model in schema.prisma` | Delete the file or run `dbfreeze migrate`. |
| `<M>: <M>.ndjson does not exist` | Run `dbfreeze migrate` or `dbfreeze export`. |
| `<M>:<line> missing column(s) ...; unknown column(s) ...` | Only the first line per kind of mismatch is shown. |
| `<file>:<line> is not valid JSON` / `must be a JSON object` | Fix that line. One object per line. |
| `No existing snapshot found. Run full \`dbfreeze export\` first` | Export everything once before using `--tables`. |
| `schema.prisma changed since the last export/migrate` | Run `dbfreeze migrate` or a full export. |
| `<M>.<f>: non-finite Float cannot be serialized to JSON` | The database holds `NaN`/`Infinity`. Fix the row. |
| `prisma migrate diff failed` | Database unreachable or schema invalid; read the Prisma output below it. |

## migrate

| Message | Fix |
|---|---|
| `<M>.<f>: type change A -> B is not supported` | See the conversion list in the README, or edit the ndjson by hand. |
| `<M>.<f>: new required column without a computable default` | Add a static `@default(...)`, or make it optional. |
| `<M>:<line> column "<f>" was made required but contains null` | Fill the value, or keep it optional. |
| `<M>:<line> column "<f>" has value "<v>", which is no longer in enum <E>` | Change that value. |
| `Warning: migration will remove snapshot data` | Not an error. Dropped columns/models lose their data. |

## commit, checkout, rm

| Message | Fix |
|---|---|
| `Use \`dbfreeze commit <name>\`` | Name may use letters, numbers, spaces, `.`, `_`, `-`. |
| `Commit "<name>" already exists` | Pick another name. |
| `Commit "<name>" does not exist` | Check `dbfreeze log`. |
| `There are uncommitted changes` | Commit first, or `checkout <name> --force` to overwrite. |
| `Archive file ... is corrupted or missing (checksum mismatch)` | That commit is damaged; use another one. |
| `No commits to diff yet` | Commit first. |

## push and seed

| Message | Meaning / fix |
|---|---|
| `prisma db push failed` | Read the Prisma output. The database may already be reset; fix and run `push` again. Prisma may also refuse `--force-reset` when an AI agent runs it. |
| `Structure was pushed, but prisma generate failed` | Run `npx prisma generate`, then `seed`. |
| `Database structure differs from schema.prisma` | Run `dbfreeze push`. Nothing was truncated. |
| `<A> references <B>. Include <A> in --tables as well` | Add `<A>` to `--tables`. |
| `seed failed` | Insert failed. Tables were truncated again. The next lines say what is wrong. |
| `Truncate after the error ALSO failed` | Tables may be partially filled. Fix the cause, run `seed` again. |

Lines that can follow `seed failed`:

| Detail | Fix |
|---|---|
| `column "<f>" must be a(n) <Type>` | Use the right JSON type. `BigInt`/`Decimal` may be strings, `DateTime` is an ISO string, `Bytes` is base64. |
| `required column "<f>" is empty` | Fill it. |
| `column "<f>" ... not in enum <E>` | Use a listed member. |
| `duplicate key (<cols>)` | `@id`/`@unique` value appears twice. |
| `contains a null byte` | Remove `\u0000`. |
| `<M> line <n>: ... foreign key constraint` | The referenced row is missing from the parent ndjson. |
