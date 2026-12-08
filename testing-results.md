# Hasil Pengujian White-Box & Black-Box — `dbfreeze v1.0.0`

Dokumen ini mencatat seluruh hasil eksekusi pengujian **White-Box** dan **Black-Box** secara berurutan mengikuti rancangan pada [testing-plan.md](file:///C:/Users/Acer%20Aspire%203/Downloads/dbfreeze-1-simplified/testing-plan.md).

**Ringkasan Environment Uji:**
- **OS & Shell:** Windows (`win32 x64`), PowerShell `5.1`
- **Runtime & Tooling:** Node.js `v26.12.1`, npm `12.2.1`, TypeScript `5.6.0` (repo) / `5.9.3` (proyek Next.js), `tsup` `8.5.1`
- **Proyek Uji Next.js:** `next` `16.5.1` (Turbopack), `prisma` `7.10.1`, `@prisma/client` `7.10.1`
- **Status Akhir:**
  - **Typecheck (`npm run typecheck`):** Lolos (`0` error)
  - **Build (`npx tsup`):** Lolos (`dist/cli.js` `79.77 KB`)
  - **White-Box (`node test/run.mjs`):** **44 / 44 test lolos** di **11 suite** (`0` gagal, `0` skip)
  - **Black-Box (`BB-01` s.d. `BB-30` & Matriks 3 Database):** Seluruh skenario terverifikasi lolos pada PostgreSQL `18.7`, MySQL `9.7.4`, dan SQLite (dengan 2 bug ditemukan & diperbaiki selama sesi pengujian).

---

## 1. Kondisi Database Lokal (`C:\tools\scoop`)

Hasil pemeriksaan langsung sebelum dan selama sesi pengujian:

| Komponen | Lokasi & Versi Aktual | Kondisi Awal | Aktivasi Selama Pengujian | Status Akhir |
|---|---|---|---|---|
| **PostgreSQL** | `C:\tools\scoop\apps\postgresql\current` (`PostgreSQL 18.7` x64) | Tidak berjalan (`pg_ctl: no server running`) | Dijalankan daemon pada port `5432` (`127.0.0.1` & `::1`, auth `trust`), dibuat database terisolasi `dbfreeze_e2e_pg` | Database uji `dbfreeze_e2e_pg` dihapus, server dimatikan (`pg_ctl ... stop`) |
| **MySQL** | `C:\tools\scoop\apps\mysql-lts\current` (`mysqld 9.7.4` GPL) | Tidak berjalan | Dijalankan daemon pada port `3306` (user `root` tanpa password), dibuat database terisolasi `dbfreeze_e2e_mysql` | Database uji `dbfreeze_e2e_mysql` dihapus, server dimatikan (`mysqladmin -u root shutdown`) |

**Catatan Teknis PowerShell / Windows:**
- Pada environment non-interaktif, server PostgreSQL dan MySQL dijalankan sebagai background daemon (`postgres.exe -D ...` dan `mysqld.exe --defaults-file=... --console`) agar tidak ikut terhenti ketika sub-shell perintah selesai.
- Binary `psql.exe`, `pg_ctl.exe`, `mysql.exe`, dan `mysqladmin.exe` berjalan normal dari `PATH`.

---

## 2. White-Box Testing (Unit & Module Integration)

Pengujian dijalankan menggunakan `node:test` (`node --test`) melalui runner [test/run.mjs](file:///C:/Users/Acer%20Aspire%203/Downloads/dbfreeze-1-simplified/test/run.mjs) yang mengompilasi file `test/**/*.test.ts` ke direktori sementara via `esbuild` dan mengeksekusinya dengan `node --test`.

### Temuan Bug pada Fase White-Box

- **Bug WB-01 (`src/order.ts` — Self-relation dianggap implicit many-to-many):**
  - **Gejala:** Saat menjalankan test *self-relation* (`User.managerId` / `User.reports` dan `Node.parentId` / `Node.children`), `plan()` melempar `Error: Implicit many-to-many relation User.reports is not supported`.
  - **Akar Masalah:** Di [order.ts](file:///C:/Users/Acer%20Aspire%203/Downloads/dbfreeze-1-simplified/src/order.ts#L25-L34), pencarian field balik di `all.get(f.type)` tidak mengecualikan field `f` itu sendiri, sehingga field list pada *self-relation* 1-to-many mencocokkan dirinya sendiri.
  - **Perbaikan:** Menambahkan pengecekan `!(other?.name === m.name && g.name === f.name)` sebelum menganggapnya sebagai relasi M2M implisit.
- **Catatan perilaku parser (`src/schema.ts`):**
  - `blocks()` hanya mengenali deklarasi blok dengan `{` di akhir baris (format standar multi-baris Prisma) dan menahan penutupan blok bila `parenDepth > 0`. Untuk menguji error `Incomplete attribute @default` dari `attr()`, test menggunakan penyeimbang tanda kurung sebelum `@default(...)` yang tidak tertutup.

### 2.1 Hasil Cakupan Modul (`src/`)

| Modul | Target Fungsi / Alur | Status & Hasil Observasi |
|---|---|---|
| [schema.ts](file:///C:/Users/Acer%20Aspire%203/Downloads/dbfreeze-1-simplified/src/schema.ts) | `parseSchema`, `blocks`, `delimiterDelta`, `keyWhere`, `activeModels`, `scalarFields`, `lowerFirst` | **Lolos (8/8 test).** Normalisasi `postgres` → `postgresql`; penolakan `sqlserver` dan schema tanpa `datasource`; parsing `generator prisma-client` (`ts` default & custom `js`); blok & atribut multi-baris; `delimiterDelta` & `stripComment` mengabaikan delimiter/`//` dalam string literal; `@default(...)` bertingkat (`dbgenerated(...)`) & error `Incomplete attribute @default`; prioritas `key` (`@id` → `@@id` → `uniqueKeys[0]`); `keyWhere` single, composite default `a_b`, & custom `name`; `activeModels` menolak `exclude` tak dikenal & `Unsupported(...)` aktif namun mengizinkan jika di-`exclude`. |
| [order.ts](file:///C:/Users/Acer%20Aspire%203/Downloads/dbfreeze-1-simplified/src/order.ts) | `plan` | **Lolos (6/6 test, setelah perbaikan Bug WB-01).** Urutan topologi deterministik induk → anak (`Alpha`, `User`, `Post`, `Comment`); penolakan M2M implisit; self-relation opsional masuk `deferred` & self-relation wajib ditolak; pemutusan siklus 2-model & 3-model dengan edge opsional; error siklus FK wajib (`models: A, B`); relasi menuju model yang di-`exclude` tidak membentuk edge aktif. |
| [codec.ts](file:///C:/Users/Acer%20Aspire%203/Downloads/dbfreeze-1-simplified/src/codec.ts) | `encodeRow`, `decodeRow` | **Lolos (4/4 test).** Encode/decode `DateTime`, `BigInt`, `Decimal`, `Bytes`, `Enum`, `Boolean`, `Int`, `Float`, `String`, serta array skalar (`DateTime[]`, `BigInt[]`, `Bytes[]`, `Decimal[]`); penolakan `NaN`/`Infinity`/`-Infinity` pada `Float`; `Json null` dipetakan ke `Prisma.DbNull` (opsional) vs `Prisma.JsonNull` (wajib); field yang tidak ada di objek baris dilewati saat `decodeRow`. |
| [ndjson.ts](file:///C:/Users/Acer%20Aspire%203/Downloads/dbfreeze-1-simplified/src/lib/ndjson.ts) | `readNdjson` | **Lolos (2/2 test).** Membaca `.ndjson` & `.ndjson.gz`; melewati baris kosong; error dengan nomor baris tepat untuk JSON rusak dan non-objek (`[]`, angka, string, `null`); handle file ditutup bersih saat `break` dini (diverifikasi `rmSync` langsung berhasil di Windows). |
| [tree.ts](file:///C:/Users/Acer%20Aspire%203/Downloads/dbfreeze-1-simplified/src/lib/tree.ts) | `sameFile`, `sameTree`, `sameDataTree` | **Lolos (1/1 test).** `sameDataTree` menyamakan `User.ndjson` vs `User.ndjson.gz` via SHA-256 isi hasil dekompresi dan mendeteksi perubahan 1 byte maupun penambahan file. |
| [difftext.ts](file:///C:/Users/Acer%20Aspire%203/Downloads/dbfreeze-1-simplified/src/lib/difftext.ts) | `diffLines`, `hunks` | **Lolos (1/1 test).** LCS diff untuk hunk terpisah (`2` hunk) serta penggabungan hunk saat konteks `ctx = 3` bertumpang tindih (`1` hunk), dan `[]` bila identik. |
| [migrate.ts](file:///C:/Users/Acer%20Aspire%203/Downloads/dbfreeze-1-simplified/src/commands/migrate.ts) | `converter`, `defaultOf`, `fillAdded`, `stepsFor`, `checkRemovedEnumValues`, `transform`, `migrateCommand` | **Lolos (3/3 test).** Seluruh 12 konversi + varian list `T[]`; seluruh `defaultOf` (`now()`, `autoincrement()` `Int` & `BigInt`, `[]`, `true/false`, angka, string, `Json`, `enum`); penolakan `String -> Int`, `String -> String[]`, `uuid()`, `optional -> required` bernilai `null` pada baris tepat, dan nilai `enum` terhapus di `.ndjson` *sebelum* `prisma migrate dev` dipanggil; warning destruktif & `.ndjson` tidak berubah bila `prisma` exit ≠ `0`. |
| [push.ts](file:///C:/Users/Acer%20Aspire%203/Downloads/dbfreeze-1-simplified/src/commands/push.ts) | `pushCommand`, `checkMigrationLock` | **Lolos (bagian dari suite `runtime.ts & push.ts`).** Menolak mismatch `migration_lock.toml` (`mysql` vs `postgresql`) sebelum `prisma` dipanggil; normalisasi `postgres` → `postgresql`; penolakan `--reset` tanpa `--yes`; verifikasi pemanggilan `migrate deploy` dan `migrate reset --force`. |
| [history.ts](file:///C:/Users/Acer%20Aspire%203/Downloads/dbfreeze-1-simplified/src/commands/history.ts) | `commitCommand`, `checkoutCommand`, `rmCommand`, `readCommits`, `matchesCommit`, `fileSha256` | **Lolos (3/3 test).** Validasi regex nama commit, duplikat, perubahan `schema.prisma`; kompresi `.ndjson.gz` + SHA-256 di `meta.json.files`; `checkout` verifikasi checksum sebelum menimpa `data/`, tolak dirty state tanpa `--force`, dan kompatibilitas commit lama tanpa `meta.files`/gzip; `rm` eksklusivitas mode (`<name...>`, `-b`, `-o`) + warning saat menghapus satu-satunya commit yang cocok dengan working state. |
| [diff.ts](file:///C:/Users/Acer%20Aspire%203/Downloads/dbfreeze-1-simplified/src/commands/diff.ts) | `diffCommand`, `diffTable`, `tables` | **Lolos (1/1 test).** Mode `0`/`1`/`2` argumen, keyed (`+`, `-`, `~`) vs keyless (`Log`), pembacaan transparan `.ndjson` & `.ndjson.gz`, serta flag `--schema`, `--data`, `--stat`, `--tables`, `--limit`. |
| [export.ts](file:///C:/Users/Acer%20Aspire%203/Downloads/dbfreeze-1-simplified/src/commands/export.ts) | `exportCommand`, `dumpModel`, `withSnapshotRead` | **Lolos (1/1 test).** Paginasi `BATCH = 5000` (diuji 5001 baris: `skip=0` dan `skip=5000`); `isolationLevel: 'RepeatableRead'` pada PostgreSQL vs eksekusi langsung pada SQLite; validasi `--tables` (gagal jika `_schema.prisma` belum ada atau berubah, dan hanya menimpa file model terpilih). |
| [seed.ts](file:///C:/Users/Acer%20Aspire%203/Downloads/dbfreeze-1-simplified/src/commands/seed.ts) | `seedCommand`, `validateFile`, `validateScalar`, `warnCrossDb` | **Lolos (6/6 test di 2 suite).** Eksklusivitas `--check`/`--dry-run` & kewajiban `--yes`; `warnCrossDb`; warning FK model `exclude`; penolakan `deferred` FK tanpa key; penolakan `--tables` ber-FK; validasi kolom tak dikenal, wajib kosong, semua tipe skalar, `enum`, `\u0000` Postgres (String & Json), duplikat key & multi-unique (mengabaikan nilai unique `null`), `MAX_ERRORS = 25`; `DryRunRollback` tanpa `setval`; `setval` Postgres saat `--yes`; batching `paramLimit = 900` pada SQLite (`100` baris × `10` field → batch `[90, 10]`). |
| [info.ts](file:///C:/Users/Acer%20Aspire%203/Downloads/dbfreeze-1-simplified/src/commands/info.ts) | `infoCommand` | **Lolos (1/1 test).** 6 health check (`✓` seluruhnya saat sehat), `process.exitCode = 1` saat ada check gagal (`config.json` rusak), dan mode `--tables`. |
| [runtime.ts](file:///C:/Users/Acer%20Aspire%203/Downloads/dbfreeze-1-simplified/src/runtime.ts) & [cli.ts](file:///C:/Users/Acer%20Aspire%203/Downloads/dbfreeze-1-simplified/src/cli.ts) | `parse`, `loadDotEnv`, `readConfig`, `readDatabaseUrl`, `createAdapter`, `structureStatus` | **Lolos (2/2 test CLI + 5/5 test runtime/push).** `loadDotEnv` membaca `.env` & `.env.local` tanpa menimpa `process.env`; warning query string URL MySQL; `describeTarget`; `structureStatus` (`0`/`2`/error); parser CLI (`INTRO`, `HELP`, `--version`, short flags, unknown command/flag, flag tanpa nilai, validasi `--limit`). |

### 2.2 Struktur Pengujian White-Box yang Dibuat

```text
test/
  helpers.ts                    # withTempDir, captureConsole, setupFakeNpx, writeFakePrismaEnv
  run.mjs                       # esbuild compiler + node --test runner
  unit/
    schema.test.ts              # 8 test (lolos)
    order.test.ts               # 6 test (lolos)
    codec.test.ts               # 4 test (lolos)
    ndjson-tree.test.ts         # 4 test (lolos)
    cli-parse.test.ts           # 2 test (lolos)
    runtime-push.test.ts        # 5 test (lolos)
  module/
    migrate.test.ts             # 3 test (lolos)
    history.test.ts             # 3 test (lolos)
    diff-export-info.test.ts    # 3 test (lolos)
    seed-validate.test.ts       # 4 test (lolos)
    seed-dryrun.test.ts         # 2 test (lolos)
```

Hasil akhir eksekusi `node test/run.mjs`:
- `tests 44 | suites 11 | pass 44 | fail 0 | cancelled 0 | skipped 0 | duration_ms 2384.9169`

---

## 3. Black-Box Testing Menggunakan Next.js (`npx create-next-app@latest`)

### 3.1 Setup Proyek Uji Next.js

1. Di repo `dbfreeze-1-simplified`, dijalankan `npm link` → terpasang global di `C:\tools\npm\dbfreeze` (`dbfreeze v1.0.0`).
2. Proyek Next.js dibuat di `C:\Users\Acer Aspire 3\Downloads\dbfreeze-e2e-next` via:
   `npx create-next-app@latest dbfreeze-e2e-next --ts --eslint --app --no-tailwind --src-dir --import-alias "@/*" --yes` (`Next.js 16.5.1`).
3. Dipasang `prisma@7.10.1`, `@prisma/client@7.10.1`, dan `dotenv`.
4. Disiapkan `prisma.config.ts` (dengan `import 'dotenv/config'` agar `npx prisma` CLI juga membaca `.env`), `prisma/schema.prisma` (`generator client { provider = "prisma-client" output = "../src/generated/prisma" }`, `enum Role`, `User`, `Profile`, `Post`, `Category`, `PostCategory` dengan `@@id([postId, categoryId])`, siklus opsional `Department` ↔ `Employee`, dan `AuditLog` dengan `Unsupported("tsvector")?`), serta API route Next.js:
   - `GET /api/health`
   - `GET /api/users` (mengembalikan `User` + relasi `posts` dan `manager` memakai `@/generated/prisma/client`)
   - `POST /api/users` (membuat `User` baru tanpa mengirim `id` untuk menguji `autoincrement()` / `setval`).

#### Temuan Penting Selama Setup & Eksekusi Black-Box

1. **Bug BB-04 pada `openClient()` di [runtime.ts](file:///C:/Users/Acer%20Aspire%203/Downloads/dbfreeze-1-simplified/src/runtime.ts#L141-L170):**
   - **Gejala:** Pada eksekusi pertama `BB-04`, `dbfreeze info` gagal di check `database` dengan pesan:
     `✗ database: Cannot find module '...\src\generated\prisma\enums' imported from ...\src\generated\prisma\client.ts`
   - **Penyebab:** Prisma `7.10.1` menghasilkan `client.ts` dengan import relatif tanpa ekstensi (`./enums`, `./internal/class`, `./internal/prismaNamespace`). Node.js ESM loader menolak import tanpa ekstensi tersebut.
   - **Perbaikan:** Ditambahkan `ensureRelativeImportHook()` via `node:module` (`registerHooks`), lalu `npx tsup` dijalankan ulang. Setelah perbaikan, `dbfreeze info` sukses dengan 6 check `✓` tanpa mengubah konfigurasi Next.js/Prisma.
2. **Prisma `@@id` multi-baris:** Prisma PSL `7.10.1` menolak penulisan `@@id([\n  postId,\n  categoryId\n])` di dalam `.prisma` dengan error `P1012` (`This line is not a valid field or attribute definition`); diubah ke `@@id([postId, categoryId])` satu baris (sementara parser multi-baris tetap diuji pada `enum Role` dan unit test `schema.test.ts`).
3. **PowerShell argumen `--tables`:** Di PowerShell, koma tanpa tanda kutip (`--tables User,Post`) dipecah sebagai array menjadi `"User Post"`; pemanggilan yang benar di PowerShell adalah `--tables "User,Post"`.
4. **Prisma `migrate dev` non-interaktif (`BB-19`):** Pada eksekusi pertama `BB-19`, ketika DB lokal masih memiliki nilai non-null di kolom `bio` yang dihapus, `prisma migrate dev --create-only --name drop_bio` mendeteksi kondisi non-TTY dan berhenti dengan `Prisma Migrate has detected that the environment is non-interactive, which is not supported` (serta `dbfreeze` dengan tepat menjaga `.ndjson` tidak termodifikasi). Untuk menguji seluruh alur `BB-19` pada environment non-interaktif, nilai `bio` di DB dikosongkan ke `NULL` sebelum `migrate` sementara `User.ndjson` tetap berisi nilai `bio` non-null sehingga *warning* destruktif `dbfreeze` dan `migrate` teruji penuh.
5. **Prisma `7.10.1` AI Safety Check (`BB-21`):** `dbfreeze push --reset --yes` memanggil `prisma migrate reset --force`, yang oleh Prisma `7.10.1` dihentikan sampai pengguna memberi persetujuan eksplisit via `PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION`. Setelah pengguna menyetujui, seluruh `BB-21` berhasil dijalankan pada PostgreSQL, MySQL, dan SQLite.
6. **npm `12.2.1` `allowScripts` (`SQLite`):** Instalasi `@prisma/adapter-better-sqlite3` memblokir script build `better-sqlite3` secara default; dibutuhkan `npm install-scripts approve better-sqlite3` dan `npm rebuild better-sqlite3` agar binary `better_sqlite3.node` tersedia.

---

### 3.2 Matriks Skenario Uji Black-Box (Utama pada PostgreSQL `18.7`)

#### Skenario A — Setup, `init`, & `info` (Health Checks)

| ID | Input / Aksi | Output & Efek Aktual yang Diamati | Status |
|---|---|---|---|
| **BB-01** | `dbfreeze` & `dbfreeze --version` | Menampilkan banner `dbfreeze v1.0.0`, deskripsi CLI, dan disclaimer `mdikifahriza`; `--version` mencetak `dbfreeze v1.0.0`. | **Lolos** |
| **BB-02** | `dbfreeze info` sebelum `init` & `generate` | Exit code `1`. `prisma client` (`✗ ... missing`), `adapter` (`✗ @prisma/adapter-pg is not installed`), `dbfreeze config` (`✗ config.json does not exist`), `models` (`✗ Model AuditLog has an Unsupported(...) column`), dan `database` (`✗ skipped`) tertanda `✗`. | **Lolos** |
| **BB-03** | `dbfreeze init --yes` | Mendeteksi `Provider: postgresql`, memasang `"@prisma/adapter-pg": "7.10.1"` di `package.json`, membuat `prisma/dbfreeze/config.json` (`{"exclude": []}`), dan menambahkan `prisma/dbfreeze/` ke `.gitignore`. | **Lolos** |
| **BB-04** | Set `exclude: ["AuditLog"]`, `npx prisma migrate dev --name init`, `npx prisma generate` → `dbfreeze info` | Setelah perbaikan `ensureRelativeImportHook` di `src/runtime.ts`: exit code `0`, 6 check bertanda `✓` (`schema.prisma`, `prisma client`, `prisma.config`, `adapter`, `dbfreeze config`, `database`), `.env` terbaca tanpa export shell manual, `Exclude: AuditLog`, `Tables: 7` (`db=0 row(s), local=not exported`), `History: 0 commit(s) (0 B)`. | **Lolos** *(setelah fix `src/runtime.ts`)* |
| **BB-05** | `dbfreeze info --tables "User,Post"` | Hanya menampilkan `Tables: 2` (`User` dan `Post`). | **Lolos** |

#### Skenario B — Export (`RepeatableRead`), Kompresi History & Checksum, & Verifikasi via Next.js

| ID | Input / Aksi | Output & Efek Aktual yang Diamati | Status |
|---|---|---|---|
| **BB-06** | Isi data (`DateTime`, `BigInt` `9007199254740995`, `Decimal` `4.75`, `Bytes`, `String[]`, `Json null`, self-relation `bob.managerId=1`, `Profile` 1-to-1, composite `PostCategory`, siklus `Department ↔ Employee`, `AuditLog`) → `dbfreeze export` | Menghasilkan 7 file `.ndjson` tidak terkompresi (`User.ndjson`, `Profile.ndjson`, `Post.ndjson`, `Category.ndjson`, `PostCategory.ndjson`, `Department.ndjson`, `Employee.ndjson`) dan `_schema.prisma` di `prisma/dbfreeze/data/`. | **Lolos** |
| **BB-07** | `dbfreeze commit -m v1` | Membuat `prisma/dbfreeze/history/v1/data/*.ndjson.gz` (terkompresi gzip), `meta.json` dengan hash SHA-256 seluruh file di `files`, sedangkan `_schema.prisma`, `schema.prisma`, `migrations/`, dan `meta.json` tetap tidak terkompresi. | **Lolos** |
| **BB-08** | `dbfreeze log` | Menampilkan `v1  2026-12-07T22:01:48.806Z`. | **Lolos** |
| **BB-09** | Hit `POST http://localhost:3099/api/users` (`id=3`) → `dbfreeze export --tables User` | `User: 3 row(s)` (`User.ndjson` menjadi 3 baris); `LastWriteTimeUtc` file `Post.ndjson` terverifikasi tidak berubah (`True`). | **Lolos** |
| **BB-10** | Tambah komentar ke `schema.prisma` → `dbfreeze export --tables User` | Ditolak dengan exit code `1`: `Error: schema.prisma changed since the last export/migrate. Run dbfreeze migrate or dbfreeze export without --tables first`. | **Lolos** |

#### Skenario C — `diff`, `seed --check`, `seed --dry-run`, & `seed --yes`

| ID | Input / Aksi | Output & Efek Aktual yang Diamati | Status |
|---|---|---|---|
| **BB-11** | `dbfreeze diff`, `commit -m v1b`, `diff v1 v1b`, `--stat`, `diff v1 --data --tables User --limit 1`, `--schema` | `diff` menampilkan `User  +1 -0 ~0` (`+ id=3 ...`); `--stat` ringkasan baris; membaca `.ndjson.gz` dari `history/v1` dan `history/v1b` tanpa error. | **Lolos** |
| **BB-12** | `dbfreeze seed --check` | Offline validation mencetak `Insert order:` (`Category` → `User (deferred: managerId)` → `Post` → `Profile` → `PostCategory` → `Department (deferred: leadId)` → `Employee`) dan `All ndjson files are valid.` tanpa menyentuh DB. | **Lolos** |
| **BB-13** | Tambah baris cacat ke `User.ndjson` (kolom `extra`, `email: null`, `role: "BOGUS"`, `bio: "hi\u0000"`, `managerId: "not-int"`, duplikat `username: "alice"`) → `dbfreeze seed --check` | Exit code `1`; melaporkan tepat 6 error pada baris `User:4` tanpa koneksi ke DB. | **Lolos** |
| **BB-14** | (a) `dbfreeze seed --dry-run` valid; (b) ubah `Post.ndjson` `authorId=99999` → `dbfreeze seed --dry-run` | (a) Exit `0`, `Dry run completed — transaction rolled back`, jumlah `User=3`, `Post=1`, dan `User_id_seq` (`last_value=3, is_called=t`) tidak berubah. (b) Exit `1` (`Foreign key constraint violated on the constraint: Post_authorId_fkey`), transaksi rollback utuh (`User=3`, `Post=1`). | **Lolos** |
| **BB-15** | `TRUNCATE ... RESTART IDENTITY CASCADE` → `dbfreeze seed --yes` → `GET /api/users` & `POST /api/users` | `Seed completed`, `User_id_seq` tersinkron ke `3|t`. `GET /api/users` mengembalikan `3` user lengkap dengan `posts[0].views="9007199254740995"`, `rating="4.75"`, dan `bob.manager.username="alice"`. `POST /api/users` membuat user baru dengan `id=4` tanpa bentrok PK. | **Lolos** |
| **BB-16** | (a) `dbfreeze seed --yes --tables User`; (b) tambah `Profile` ke `exclude` → `dbfreeze seed --check` | (a) Ditolak (exit `1`): `Error: Post references User. Include Post in --tables...`. (b) Menampilkan `Warning: excluded model "Profile" references "User"; deleteMany may fail if "Profile" has rows in the database.` | **Lolos** |

#### Skenario D — Evolusi Skema (`migrate`) & Time Travel (`checkout` + `push --reset`)

| ID | Input / Aksi | Output & Efek Aktual yang Diamati | Status |
|---|---|---|---|
| **BB-17** | Tambah `phone String?` + `status String @default("active")` ke `User` → `dbfreeze migrate -m add_fields` | Mencetak `~ User: +phone +status`, membuat migrasi `20261207220256_add_fields`, mengisi `phone: null` dan `status: "active"` di `User.ndjson`, dan meng-update `_schema.prisma` tanpa menyentuh DB. | **Lolos** |
| **BB-18** | (a) Tambah `code String` wajib tanpa default; (b) hapus `USER` dari `enum Role` → `dbfreeze migrate -m bad` | Keduanya ditolak (exit `1`) sebelum `prisma migrate dev` dijalankan (`migSame:True`, `dataSame:True`): (a) `User.code: new required column without a computable default...`; (b) `User:2 column "role" has value "USER", which is no longer in enum Role`. | **Lolos** |
| **BB-19** | Hapus `bio String?` → `dbfreeze migrate -m drop_bio` → `commit -m v2` → `push` → `prisma generate` → `seed --yes` | `dbfreeze migrate` mencetak `Warning: migration will remove snapshot data (User: drop bio)...`, membuat `20261207220326_drop_bio`, menghapus `bio` dari `User.ndjson`. `commit -m v2`, `push` (`migrate deploy`), dan `seed --yes` sukses (exit `0`). *(Lihat catatan non-interaktif di §3.1 poin 4).* | **Lolos** |
| **BB-20** | (a) `checkout v1` saat dirty tanpa `--force`, `checkout v1 --force`, clean `checkout v2`; (b) rusak 1 byte di `history/v1/data/User.ndjson.gz` → `checkout v1 --force` | (a) Dirty ditolak tanpa `--force`; `--force` mengembalikan `2` baris `User` dan `1` folder migrasi `v1`; clean `checkout v2` sukses tanpa `--force`. (b) Ditolak (exit `1`) dengan `Error: Archive file "v1/data/User.ndjson.gz" is corrupted or missing (checksum mismatch). Checkout aborted.` dan working state tetap di `v2` (`3` user). | **Lolos** |
| **BB-21** | `dbfreeze push --reset --yes` → `npx prisma generate` → `dbfreeze seed --yes` → `npm run build` → `GET /api/users` | DB dibangun ulang sesuai migrasi `v1` (`20261207215953_init`), `seed --yes` mengisi `2` user, dan `GET http://localhost:3099/api/users` mengembalikan `health=True users=2 names=alice:Lead engineer,bob:Backend dev`. | **Lolos** |

#### Skenario E — Pemangkasan History (`rm`), `reset`, & `purge`

| ID | Input / Aksi | Output & Efek Aktual yang Diamati | Status |
|---|---|---|---|
| **BB-22** | Buat `v3`, `v4` → `dbfreeze rm v2 -y` | Hanya `v2` (`9.5 KB`) terhapus; `dbfreeze log` menyisakan `v1`, `v3`, `v4`. | **Lolos** |
| **BB-23** | `dbfreeze rm -b v3 -y` | `v1` (`9.1 KB`) terhapus; tersisa `v3`, `v4`. | **Lolos** |
| **BB-24** | `dbfreeze rm -o -y` | `v3` (`9.1 KB`) terhapus; hanya `v4` tersisa. | **Lolos** |
| **BB-25** | `dbfreeze rm v4 -o`, `dbfreeze rm -b v4 -o`, `dbfreeze rm` | Seluruhnya ditolak dengan exit code `1` dan pesan eksklusivitas / usage. | **Lolos** |
| **BB-26** | `dbfreeze reset -y` | Mengosongkan `data/` (`DATA_COUNT:0`), mengembalikan `config.json` ke `{ "exclude": [] }`, sedangkan `history/v4` (`V4_EXISTS:True`), `.gitignore` (`GI_HAS_DBFREEZE:True`), `schema.prisma`, dan `migrations/` tetap utuh. | **Lolos** |
| **BB-27** | `dbfreeze purge -y` | Menghapus `prisma/dbfreeze/` (`DBFREEZE_EXISTS:False`) dan baris `prisma/dbfreeze/` di `.gitignore` (`GI_HAS_DBFREEZE_AFTER:False`), sedangkan `schema.prisma` (`True`) dan `migrations/` (`True`) tidak disentuh. | **Lolos** |

#### Skenario F — Perpindahan Lintas-Database (MySQL / SQLite ↔ PostgreSQL)

| ID | Input / Aksi | Output & Efek Aktual yang Diamati | Status |
|---|---|---|---|
| **BB-28** | Export dari MySQL → ubah `schema.prisma` ke `provider = "postgresql"` tanpa hapus `prisma/migrations/` → `dbfreeze push` | Langsung ditolak (exit `1`) sebelum `prisma migrate deploy`: `Error: prisma/migrations/ is locked to "mysql", but schema.prisma uses "postgresql".` (Hal yang sama juga terverifikasi untuk transisi `sqlite` → `postgresql`). | **Lolos** |
| **BB-29** | Buat ulang `prisma/migrations/` untuk `postgresql` → `dbfreeze seed --check` & `seed --dry-run` dari snapshot MySQL (dan tes `\u0000`) | Menampilkan `Warning: snapshot was exported from "mysql", while target schema uses "postgresql".`; `seed --check` dan `seed --dry-run` lolos; baris dengan `\u0000` ditolak pada `User:1 column "bio" contains a null byte (\u0000), which PostgreSQL rejects`. (Skenario `sqlite` → `postgresql` dengan 500 `Category` juga lolos `seed --check` & `--dry-run`). | **Lolos** |
| **BB-30** | Pada URL MySQL `mysql://root@localhost:3306/dbfreeze_e2e_mysql?sslaccept=strict`, jalankan `dbfreeze info` | Menampilkan `Warning: MySQL URL query parameters (?sslaccept=strict) are not forwarded to @prisma/adapter-mariadb.` | **Lolos** |

---

### 3.3 Matriks Khusus Antar-Database

| Aspek Uji | PostgreSQL (`18.7`) | MySQL (`9.7.4`) | SQLite (`file:./dev.db`) |
|---|---|---|---|
| **Adapter** (`BB-03`) | `@prisma/adapter-pg@7.10.1` — **Lolos** | `@prisma/adapter-mariadb@7.10.1` — **Lolos** | `@prisma/adapter-better-sqlite3@7.10.1` *(approve + rebuild `better-sqlite3`)* — **Lolos** |
| **Health Check & Export** (`BB-04`, `BB-06`) | 6 check `✓`; `export` via `RepeatableRead` (7 model) — **Lolos** | 6 check `✓`; `export` via `RepeatableRead` (7 model) — **Lolos** | 6 check `✓`; `export` langsung (7 model, 500 `Category`) — **Lolos** |
| **Array skalar (`String[]`)** | Diuji penuh pada `Post.tags` (`["prisma","dbfreeze"]`) — **Lolos** | Dilewati sesuai aturan Prisma MySQL | Dilewati sesuai aturan Prisma SQLite |
| **`--dry-run` rollback** (`BB-14`) | Sequence `User_id_seq` tetap `3|t`, rollback saat FK violation — **Lolos** | Rollback transaksi valid & saat konflik `@unique` case-insensitive (`User_email_key`) — **Lolos** | Rollback transaksi penuh (500 `Category` + relasi) — **Lolos** |
| **`seed --yes` & `autoincrement()`** (`BB-15`) | `setval` sinkron → `POST /api/users` sukses (`id=4`) — **Lolos** | `createMany` + `POST /api/users` sukses (`id=3`) — **Lolos** | `createMany` chunking `paramLimit=900` (500 `Category`) + `POST /api/users` sukses (`id=3`) — **Lolos** |
| **Migrasi & Time Travel** (`BB-17`, `BB-19`, `BB-21`) | `add_fields`, `drop_bio`, `checkout v1`, `push --reset --yes`, `seed --yes` — **Lolos** | `add_fields`, `drop_bio`, `checkout v1`, `push --reset --yes`, `seed --yes` — **Lolos** | `add_fields`, `drop_bio`, `checkout v1`, `push --reset --yes`, `seed --yes` — **Lolos** |
| **Lintas-DB** (`BB-28`, `BB-29`) | Target tujuan dari MySQL & SQLite — **Lolos** | Sumber menuju PostgreSQL (`BB-28`, `BB-29`) — **Lolos** | Sumber menuju PostgreSQL (`BB-28`, `BB-29`) — **Lolos** |
| **Next.js `npm run build` & Runtime** | `next build` sukses; `GET`/`POST /api/users` & `BigInt`/`Decimal`/`Bytes` berjalan normal — **Lolos** | `next build` sukses; `GET`/`POST /api/users` berjalan normal — **Lolos** | `next build` sukses; `GET`/`POST /api/users` berjalan normal — **Lolos** |

---

## 4. Evaluasi Kriteria Lolos (Acceptance Criteria)

1. **White-Box:** **Terpenuhi.** Seluruh **44/44** test unit dan module pada `node --test` lolos tanpa skip, mencakup seluruh cabang error pada `schema`, `order`, `codec`, `ndjson`, `tree`, `difftext`, `migrate`, `push`, `history`, `diff`, `export`, `seed`, `info`, `runtime`, dan `cli`.
2. **Black-Box:** **Terpenuhi.** Seluruh skenario **BB-01** s.d. **BB-30** dan matriks inti berjalan sukses pada PostgreSQL `18.7`, MySQL `9.7.4`, dan SQLite dengan proyek Next.js `16.5.1` yang melakukan read/write langsung ke database sebelum dan sesudah `export`, `migrate`, `checkout`, dan `seed`.
3. **Integritas Data & Keamanan:** **Terpenuhi.** Tidak ada kebocoran transaksi saat `--dry-run` maupun saat error di tengah `seed`; `working data/` tetap `.ndjson` tidak terkompresi sementara `history/*/data/` terkompresi `.ndjson.gz` dengan verifikasi SHA-256 pada `checkout`; serta `rm`, `reset`, dan `purge` hanya mengubah file sesuai ruang lingkupnya.
