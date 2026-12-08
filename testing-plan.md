# Rancangan White-Box & Black-Box Testing — `dbfreeze v1.0.0`

Dokumen ini berisi rancangan lengkap pengujian **White-Box** dan **Black-Box** untuk `dbfreeze v1.0.0` (Prisma `7.10.1`), termasuk hasil pemeriksaan kondisi PostgreSQL dan MySQL di `C:\tools\scoop` serta skenario uji end-to-end menggunakan proyek Next.js (`npx create-next-app@latest`).

---

## 1. Kondisi Database Lokal (`C:\tools\scoop`)

Hasil pemeriksaan langsung pada environment lokal:

| Komponen | Lokasi Instalasi | Versi | Data Directory | Status Saat Ini |
|---|---|---|---|---|
| **PostgreSQL** | `C:\tools\scoop\apps\postgresql\current` | `18.7-1` | `C:\tools\scoop\apps\postgresql\current\data` (ada) | **Tidak berjalan** (`pg_ctl: no server running`, port `5432` tidak aktif) |
| **MySQL** | `C:\tools\scoop\apps\mysql-lts\current` | `9.7.4` | `C:\tools\scoop\apps\mysql-lts\current\data` (ada, `my.ini` ada) | **Tidak berjalan** (tidak ada proses `mysqld`, port `3306` tidak aktif) |

Kedua binary (`psql.exe`, `pg_ctl.exe`, `postgres.exe`, `mysql.exe`, `mysqld.exe`) sudah tersedia di `PATH`.

### Perintah Menyalakan / Mematikan Database untuk Sesi Pengujian

```powershell
# 1. Start & Stop PostgreSQL (port 5432)
pg_ctl -D "C:\tools\scoop\apps\postgresql\current\data" -l "C:\tools\scoop\apps\postgresql\current\pg.log" start
pg_ctl status -D "C:\tools\scoop\apps\postgresql\current\data"
# Stop setelah selesai:
pg_ctl -D "C:\tools\scoop\apps\postgresql\current\data" stop

# 2. Start & Stop MySQL (port 3306) — jalankan di terminal terpisah atau background
Start-Process "C:\tools\scoop\apps\mysql-lts\current\bin\mysqld.exe" -ArgumentList '--defaults-file="C:\tools\scoop\apps\mysql-lts\current\my.ini"' -WindowStyle Hidden
# Stop setelah selesai:
mysqladmin -u root shutdown
```

---

## 2. White-Box Testing (Unit & Module Integration)

White-box testing menguji logika internal, percabangan (`if/else`, `switch`), batas error, dan struktur data di dalam `src/` menggunakan `node:test` (`node --test`). Semua jalur kode diuji langsung terhadap fungsi dan state internalnya.

### 2.1 Peta Cakupan Modul (`src/`)

| Modul | Target Fungsi / Alur | Percabangan & Kondisi Kritis yang Wajib Diuji |
|---|---|---|
| [schema.ts](src/schema.ts) | `parseSchema`, `blocks`, `delimiterDelta`, `keyWhere`, `activeModels`, `scalarFields` | • Normalisasi `provider = "postgres"` → `'postgresql'` dan penolakan provider selain `postgresql`/`mysql`/`sqlite`<br>• Generator `prisma-client` dengan `output` string literal & `generatedFileExtension` (`ts` default vs custom)<br>• Parsing blok & deklarasi multi-baris (`(...)` dan `[...]`) dengan `delimiterDelta` yang mengabaikan delimiter di dalam string literal<br>• Ekstraksi daftar anggota setiap `enum` ke `enums: Map<string, Set<string>>` (mengabaikan `@@map` di blok enum)<br>• `stripComment()` mengabaikan `//` di dalam string literal dan memotong komentar di luar string<br>• Atribut `@default(...)` bertingkat dan error atribut tidak tertutup<br>• Pengumpulan seluruh `@unique` dan `@@unique` ke `Model.uniqueKeys`, serta prioritas `Model.key` (`@id` → `@@id` → `uniqueKeys[0]`)<br>• `keyWhere` untuk single PK vs composite PK (default `a_b` vs custom `name`)<br>• `activeModels` menolak model tidak dikenal di `exclude` dan menolak model aktif yang punya `Unsupported(...)`, namun mengizinkan jika model ber-`Unsupported` masuk `exclude` |
| [order.ts](src/order.ts) | `plan` | • Pengurutan deterministik (`names.sort()`) dan urutan topologi induk → anak<br>• Penolakan relasi many-to-many implisit (dua sisi list tanpa `fields`)<br>• Self-relation opsional masuk `deferred`, self-relation wajib ditolak<br>• Siklus FK 2-model dan 3-model dengan minimal 1 edge opsional → memutus siklus lewat `deferred`<br>• Siklus FK yang seluruh edge-nya wajib → melempar error dengan daftar model yang terjebak<br>• Relasi menuju model yang di-`exclude` (`!active.has(f.type)`) tidak membentuk edge aktif |
| [codec.ts](src/codec.ts) | `encodeRow`, `decodeRow` | • `DateTime` (`Date` ↔ ISO-8601), `BigInt` (`bigint` ↔ string), `Decimal` (`.toFixed()` → string), `Bytes` (`Uint8Array` ↔ base64), `Enum`, `Boolean`, `Int`, `Float`<br>• Penolakan `Float` bernilai `NaN` / `Infinity` / `-Infinity` saat `encodeRow` agar tidak diam-diam berubah menjadi `null`<br>• `Json` bernilai `null`: opsional → `Prisma.DbNull`, wajib → `Prisma.JsonNull`<br>• Array skalar (`isList: true`) untuk `DateTime[]`, `BigInt[]`, `Bytes[]`, `Decimal[]`<br>• Field yang tidak ada di objek baris (`!(f.name in row)`) tidak diisi ulang saat decode |
| [ndjson.ts](src/lib/ndjson.ts) | `readNdjson` | • Membaca `.ndjson` plain dan `.ndjson.gz` terkompresi gzip<br>• Melewati baris kosong / whitespace<br>• Error dengan nomor baris yang tepat untuk JSON tidak valid dan nilai non-objek (`[]`, angka, string, `null`)<br>• Penutupan stream/fd bila loop dihentikan lebih awal (`break`) |
| [tree.ts](src/lib/tree.ts) | `sameFile`, `sameTree`, `sameDataTree` | • `sameDataTree` menormalisasi `Model.ndjson` (working) vs `Model.ndjson.gz` (history) dengan membandingkan hash SHA-256 isi setelah dekompresi<br>• Deteksi perbedaan jika file ditambah, dihapus, atau 1 byte di dalam `.ndjson.gz` berubah |
| [difftext.ts](src/lib/difftext.ts) | `diffLines`, `hunks` | • LCS diff untuk baris ditambah, dihapus, dan tidak berubah<br>• Penggabungan hunk yang konteksnya (`ctx = 3`) saling tumpang tindih |
| [migrate.ts](src/commands/migrate.ts) | `converter`, `defaultOf`, `fillAdded`, `stepsFor`, `checkRemovedEnumValues`, `transform`, `migrateCommand` | • Seluruh 12 entri `CONVERSIONS` (termasuk varian list `T[]`) dan penolakan konversi tidak didukung (`String>Int`, scalar ↔ list)<br>• `defaultOf`: `now()`, `autoincrement()` (`Int` `1..N`, `BigInt` `'1'..'N'`), `[]`, `true/false`, angka, string kutip, `Json`, `enum`; penolakan `uuid()`/`cuid()`/`dbgenerated()`/`Bytes` pada kolom wajib baru di tabel berisi data<br>• Kolom `optional → required` ditolak pada nomor baris tepat jika ada nilai `null`<br>• `checkRemovedEnumValues`: menolak jika anggota `enum` yang dihapus masih dipakai pada `.ndjson` sebelum `prisma migrate dev` dijalankan<br>• Peringatan bila perubahan skema melakukan `drop` model atau menghapus kolom pada file `.ndjson` non-kosong<br>• Fase validasi (langkah 1) gagal *sebelum* `prisma migrate dev` dipanggil; jika `prisma migrate dev` exit ≠ 0, `.ndjson` tidak berubah |
| [push.ts](src/commands/push.ts) | `pushCommand`, `checkMigrationLock` | • Membaca `prisma/migrations/migration_lock.toml` (normalisasi `postgres` → `postgresql`) dan menolak sebelum menjalankan `prisma migrate deploy`/`reset` jika `provider` tidak cocok dengan `schema.prisma`<br>• Penolakan `--reset` tanpa `--yes` |
| [history.ts](src/commands/history.ts) | `commitCommand`, `checkoutCommand`, `rmCommand`, `readCommits`, `matchesCommit`, `fileSha256` | • Validasi regex nama commit, penolakan nama duplikat, penolakan jika `schema.prisma` berubah dari `_schema.prisma`<br>• `commit`: file `*.ndjson` terkompresi menjadi `*.ndjson.gz`, checksum SHA-256 tiap file di `data/` tersimpan di `meta.json.files`, sedangkan `_schema.prisma`, `schema.prisma`, `migrations/`, `meta.json` tidak terkompresi<br>• `checkout`: memverifikasi checksum `meta.files` sebelum mengubah `data/`, menolak jika file arsip korup/hilang; menolak jika working state berubah tanpa `--force`; mendekomp `.ndjson.gz` ke `data/*.ndjson`; tetap kompatibel dengan commit lama tanpa `meta.files` maupun tanpa gzip<br>• `rm`: eksklusivitas mode (`<name...>`, `-b`, `-o`), warning jika menghapus satu-satunya commit yang cocok dengan working state, penghapusan `meta.json` lebih dulu sebelum `rmSync` |
| [diff.ts](src/commands/diff.ts) | `diffCommand`, `diffTable`, `tables` | • Mode 0 arg (commit terakhir vs working), 1 arg, 2 arg<br>• Diff keyed (`+`, `-`, `~` per kolom) vs diff keyless (bag count)<br>• Pembacaan transparan `.ndjson` dan `.ndjson.gz`; flag `--schema`, `--data`, `--stat`, `--tables`, `--limit` |
| [export.ts](src/commands/export.ts) | `exportCommand`, `dumpModel`, `withSnapshotRead` | • Paginasi batch `BATCH = 5000` dengan `orderBy` PK<br>• Pembungkusan dalam `$transaction(..., { isolationLevel: 'RepeatableRead' })` untuk `postgresql` & `mysql`, serta eksekusi langsung pada `sqlite`<br>• Partial `--tables`: gagal jika `_schema.prisma` belum ada atau berbeda dari `schema.prisma`, dan hanya mengganti file model terpilih |
| [seed.ts](src/commands/seed.ts) | `seedCommand`, `validateFile`, `validateScalar`, `warnCrossDb` | • Mutual-exclusivity `--check` vs `--dry-run`; kewajiban `--yes` hanya saat eksekusi penuh<br>• `warnCrossDb`: peringatan lintas-DB bila `data/_schema.prisma` berbeda `provider` dengan `schema.prisma`<br>• Peringatan bila ada model di `exclude` yang memiliki FK ke model target `seed`<br>• Penolakan bila ada model ber-`deferred` FK tanpa `@id`/`@unique`<br>• `validateScalar` & `validateFile`: validasi kolom tak dikenal, kolom wajib null/absent tanpa default, seluruh tipe skalar (`Int`, `Float`, `Boolean`, `String`, `BigInt`, `Decimal`, `DateTime`, `Bytes`, `Json`), anggota `enum`, null byte `\u0000` (String & Json) saat `provider === 'postgresql'`, duplikat pada `m.key` dan seluruh `m.uniqueKeys` (mengabaikan baris jika ada field unique bernilai null), batas `MAX_ERRORS = 25`<br>• Penolakan `--tables` jika ada model luar `--tables` yang mereferensikan model terpilih<br>• Batas parameter batch `paramLimit = 900` untuk `sqlite` dan `30000` untuk `postgresql`/`mysql`<br>• `--dry-run` melempar `DryRunRollback` setelah `count()` dan **tidak** menjalankan `setval` Postgres<br>• Eksekusi penuh menjalankan `setval` pada Postgres untuk kolom `@default(autoincrement())` |
| [info.ts](src/commands/info.ts) | `infoCommand` | • Mode tanpa flag: menjalankan semua 6 health check (`schema.prisma`, `prisma client`, `prisma.config`, `adapter`, `dbfreeze config`, `database`) dan mengatur `process.exitCode = 1` bila ada yang `ok: false`<br>• Mode `--tables`: menampilkan perbandingan baris DB vs lokal khusus model terpilih |
| [runtime.ts](src/runtime.ts) & [cli.ts](src/cli.ts) | `parse`, `loadDotEnv`, `readConfig`, `readDatabaseUrl`, `createAdapter`, `structureStatus` | • `loadDotEnv`: membaca `.env` & `.env.local` tanpa menimpa variable yang sudah ada di `process.env`<br>• Peringatan saat URL MySQL mengandung query string (`u.search`) yang tidak diteruskan ke `PrismaMariaDb`<br>• Parsing short flag (`-m`, `-y`, `-h`, `-b`, `-o`, `-v`), `--flag=val`, flag tak dikenal, flag tanpa nilai, validasi `--limit` integer ≥ 0<br>• `describeTarget` untuk `file:`, URL dengan/tanpa port, dan URL rusak<br>• Penanganan status exit code `prisma migrate diff` (`0`, `2`, error lain) |

### 2.2 Contoh Struktur Pengujian White-Box

```text
test/
  unit/
    schema.test.ts       # parseSchema (multi-line, enums, uniqueKeys), keyWhere, activeModels
    order.test.ts        # topological sort, cycle breaking, implicit M2M error
    codec.test.ts        # encodeRow/decodeRow semua tipe skalar, NaN/Infinity error, Json null, list
    ndjson-tree.test.ts  # readNdjson (.ndjson & .ndjson.gz), sameDataTree, difftext
    cli-parse.test.ts    # flag parser, --limit, --version, error exit code
    runtime-push.test.ts # loadDotEnv, MySQL URL query warning, migration_lock.toml check
  module/
    migrate.test.ts      # temp dir + mock runPrisma: dry-validate, removed enum values, drop warning
    history.test.ts      # temp dir: commit gzip + meta.files checksum, checkout verify, matchesCommit, rm
    seed-validate.test.ts# validateFile (enum, scalar, \u0000 Postgres, multi-unique), warnCrossDb, exclude FK warn
    seed-dryrun.test.ts  # mock Prisma client + $transaction rollback check + SQLite paramLimit=900
```

> **Catatan White-Box:** Untuk fungsi yang memanggil `runPrisma()` (`migrate`, `push`, `assertStructureMatches`), di level unit/module cukup memisahkan helper murni (`stepsFor`, `converter`, `fillAdded`, `transform`) atau memakai direktori sementara (`fs.mkdtempSync`) dan mock delegate Prisma, sedangkan integrasi penuh terhadap `prisma` CLI asli diuji pada fase Black-Box di bawah.

---

## 3. Black-Box Testing Menggunakan Next.js (`npx create-next-app@latest`)

Black-box testing memperlakukan `dbfreeze` (`node .../dist/cli.js` atau hasil `npm link`) sepenuhnya dari sudut pandang pengguna akhir di dalam proyek aplikasi **Next.js** nyata, terhubung ke **PostgreSQL 18.7-1**, **MySQL 9.7.4**, dan **SQLite**.

### 3.1 Setup Proyek Uji Next.js

Buat proyek uji di luar repo `dbfreeze` (atau beberapa profil `.env` / schema per database):

```powershell
# 1. Link CLI dbfreeze lokal agar bisa dipanggil layaknya paket terpasang
cd "C:\Users\Acer Aspire 3\Downloads\dbfreeze-1-simplified"
npm link

# 2. Buat proyek uji Next.js (non-interaktif)
cd "C:\Users\Acer Aspire 3\Downloads"
npx create-next-app@latest dbfreeze-e2e-next --ts --eslint --app --no-tailwind --src-dir --import-alias "@/*" --yes
cd dbfreeze-e2e-next

# 3. Pasang Prisma 7.10.1 (versi exact sesuai syarat dbfreeze)
npm install prisma@7.10.1 @prisma/client@7.10.1 --save-exact
npm install dotenv
```

Siapkan `prisma/schema.prisma` yang menguji beragam fitur skema sekaligus:
- Generator `prisma-client` dengan `output = "../src/generated/prisma"`
- `enum Role { ADMIN USER }` (format multi-baris untuk menguji parser multi-baris)
- `User` (PK `Int @id @default(autoincrement())`, `email String @unique`, `username String @unique`, `role Role`, `meta Json?`, `bio String?`, self-relation opsional `managerId Int?` → `manager User?`)
- `Profile` (PK `String @id`, 1-to-1 ke `User`)
- `Post` (`BigInt` / `Decimal` / `DateTime` / `Bytes` / `Boolean`, FK wajib ke `User`)
- `Category` & `PostCategory` (join model eksplisit dengan composite `@@id([postId, categoryId])` multi-baris)
- Siklus opsional (`Department` ↔ `Employee` opsional)
- Model `AuditLog` dengan kolom `Unsupported("tsvector")` *(di Postgres)* atau khusus untuk menguji `exclude` di `config.json`.

Siapkan route API Next.js (`src/app/api/health/route.ts` dan `src/app/api/users/route.ts`) yang melakukan:
- `GET /api/users`: membaca semua `User` + relasi `posts` & `manager` memakai `@/generated/prisma/client`.
- `POST /api/users`: membuat `User` baru tanpa mengirim `id` (untuk membuktikan `autoincrement()` / `setval` bekerja setelah `dbfreeze seed --yes`!).

---

### 3.2 Matriks Skenario Uji Black-Box

#### Skenario A — Setup, `init`, & `info` (Health Checks)
| ID | Input / Aksi | Kondisi Awal | Output & Efek yang Diharapkan |
|---|---|---|---|
| BB-01 | `dbfreeze` (tanpa argumen) & `dbfreeze --version` | Proyek baru | Menampilkan `INTRO` (versi `v1.0.0`, disclaimer personal use `mdikifahriza`) dan `dbfreeze v1.0.0`. |
| BB-02 | `dbfreeze info` sebelum `init` | DB nyala, belum `dbfreeze init`, client belum di-generate | Exit code `1`; check `prisma client` & `dbfreeze config` ditandai `✗` dengan instruksi perbaikan jelas. |
| BB-03 | `dbfreeze init --yes` | Adapter belum terpasang | Mendeteksi provider (`postgresql`/`mysql`/`sqlite`), memasang adapter `@7.10.1` exact, membuat `prisma/dbfreeze/config.json`, menambahkan `prisma/dbfreeze/` ke `.gitignore`. |
| BB-04 | `npx prisma migrate dev --name init` + `npx prisma generate` → `dbfreeze info` | DB nyala dan struktur sinkron; `.env` tidak di-export manual ke shell | `loadDotEnv` membaca `.env`; seluruh check bertanda `✓`; menampilkan `Exclude`, daftar `Tables` (`db=0 row(s), local=not exported`), dan `History: 0 commit(s)`. |
| BB-05 | `dbfreeze info --tables User,Post` | DB memiliki data awal | Hanya menampilkan jumlah baris DB vs lokal untuk `User` dan `Post`. |

#### Skenario B — Export (`RepeatableRead`), Kompresi History & Checksum, & Verifikasi via Next.js
| ID | Input / Aksi | Kondisi Awal | Output & Efek yang Diharapkan |
|---|---|---|---|
| BB-06 | Isi data awal (termasuk `DateTime`, `BigInt`, `Decimal`, `Bytes`, `Json null`, self-relation, composite PK) lalu `dbfreeze export` | DB berisi data beragam tipe (Postgres/MySQL berjalan dalam `RepeatableRead`) | Membuat `prisma/dbfreeze/data/<Model>.ndjson` (tidak terkompresi) dan `_schema.prisma`. |
| BB-07 | `dbfreeze commit -m v1` | Data sudah di-export | Membuat `history/v1/data/<Model>.ndjson.gz` (valid gzip), mencatat SHA-256 tiap file di `history/v1/meta.json` (`files`), sedangkan `_schema.prisma`, `schema.prisma`, `migrations/`, `meta.json` tetap tidak terkompresi. |
| BB-08 | `dbfreeze log` | Ada commit `v1` | Menampilkan `v1` beserta timestamp ISO. |
| BB-09 | Hit `POST /api/users` di Next.js lalu `dbfreeze export --tables User` | `User` bertambah 1 baris di DB | Hanya `User.ndjson` yang diperbarui; file `.ndjson` model lain tidak berubah timestamp/isinya. |
| BB-10 | `dbfreeze export --tables User` setelah `schema.prisma` diubah tanpa `migrate` | `schema.prisma` ≠ `_schema.prisma` | Ditolak dengan error agar tidak mencampur versi skema di `data/`. |

#### Skenario C — `diff`, `seed --check`, `seed --dry-run`, & `seed --yes`
| ID | Input / Aksi | Kondisi Awal | Output & Efek yang Diharapkan |
|---|---|---|---|
| BB-11 | `dbfreeze diff` (0 arg), `dbfreeze diff v1` (1 arg), `dbfreeze diff v1 v2` (2 arg), `--stat`, `--schema`, `--data`, `--tables User`, `--limit 5` | Ada perbedaan skema & data antar commit | Menampilkan diff skema & baris data (`+`, `-`, `~`) termasuk membaca `.ndjson.gz` di `history/` tanpa error. |
| BB-12 | `dbfreeze seed --check` | File `.ndjson` valid | Memvalidasi lokal tanpa koneksi/ubah DB, mencetak `Insert order` (induk sebelum anak + catatan `deferred`), tidak meminta `--yes`. |
| BB-13 | Edit `User.ndjson` (kolom tak dikenal / wajib null / nilai `enum` tidak valid / tipe salah seperti `Int` diisi string / duplikat key non-PK `username` / null byte `\u0000` di Postgres) → `dbfreeze seed --check` | File `.ndjson` cacat | Menolak dengan nomor baris dan pesan error yang akurat tanpa menyentuh DB. |
| BB-14 | `dbfreeze seed --dry-run` (lalu uji konflik constraint DB asli seperti case-insensitive `@unique` di MySQL atau `@db.VarChar` overflow) | DB terhubung | Pada data valid: berjalan dalam transaksi lalu rollback; jumlah baris DB & sequence Postgres tidak berubah. Pada konflik constraint DB: menampilkan error DB dan rollback. |
| BB-15 | `dbfreeze seed --yes` → hit `GET /api/users` & `POST /api/users` di Next.js | DB kosong atau data berbeda | `GET /api/users` mengembalikan seluruh data & tipe secara utuh; `POST /api/users` berhasil membuat record baru tanpa bentrok primary key (`setval` sinkron). |
| BB-16 | `dbfreeze seed --yes --tables User` (sementara `Post` mereferensikan `User`) & skenario model ter-`exclude` yang merujuk `User` | `Post` tidak disertakan / ada model excluded ber-FK | `Post` ditolak sebelum menyentuh DB; model excluded memunculkan `Warning` FK sebelum transaksi berjalan. |

#### Skenario D — Evolusi Skema (`migrate`) & Time Travel (`checkout` + `push --reset`)
| ID | Input / Aksi | Kondisi Awal | Output & Efek yang Diharapkan |
|---|---|---|---|
| BB-17 | Tambah kolom opsional `phone String?` + kolom wajib ber-default `status String @default("active")` → `dbfreeze migrate -m add_fields` | `data/` berisi baris lama | Membuat folder migrasi baru di `prisma/migrations/`, memperbarui semua `.ndjson` + `_schema.prisma`, DB remote belum tersentuh. |
| BB-18 | (a) Tambah kolom wajib tanpa default `code String` pada tabel berisi data; (b) hapus anggota `enum Role` yang masih dipakai di `User.ndjson` → `dbfreeze migrate -m bad` | Tabel berisi >0 baris / enum terpakai | Keduanya ditolak sebelum `prisma migrate dev` dijalankan; `migrations/` dan `.ndjson` tidak berubah. |
| BB-19 | Hapus satu kolom opsional pada model berisi data → `dbfreeze migrate -m drop_bio` → `dbfreeze commit -m v2` → `dbfreeze push` → `dbfreeze seed --yes` | Ada data di kolom yang dihapus | `migrate` menampilkan `Warning` penghapusan data sebelum eksekusi; `push` menjalankan `prisma migrate deploy`, `seed --yes` mengisi data versi `v2`. |
| BB-20 | (a) `dbfreeze checkout v1` saat ada perubahan belum di-commit vs bersih; (b) rusak 1 byte di `history/v1/data/User.ndjson.gz` lalu `dbfreeze checkout v1 --force` | Kondisi normal & kondisi arsip korup | (a) Tanpa `--force` ditolak; dengan bersih/`--force`, mengembalikan `data/*.ndjson`, `schema.prisma`, dan `migrations/` ke `v1`. (b) Checksum di `meta.json` mendeteksi korupsi arsip dan membatalkan `checkout` sebelum menimpa `data/`. |
| BB-21 | `dbfreeze push --reset --yes` → `dbfreeze seed --yes` → `npx prisma generate` → cek Next.js `GET /api/users` | Setelah `checkout v1` | DB target dibangun ulang sesuai `v1` dan Next.js kembali membaca data `v1` dengan benar. |

#### Skenario E — Pemangkasan History (`rm`), `reset`, & `purge`
| ID | Input / Aksi | Kondisi Awal | Output & Efek yang Diharapkan |
|---|---|---|---|
| BB-22 | Buat 4 commit (`v1`, `v2`, `v3`, `v4`) → `dbfreeze rm v2 -y` | 4 commit di `history/` | Hanya `v2` terhapus; `v1`, `v3`, `v4` tetap utuh dan bisa di-`diff`/`checkout`. |
| BB-23 | `dbfreeze rm -b v3 -y` | Tersisa `v1`, `v3`, `v4` | `v1` terhapus; `v3` dan `v4` tetap ada. |
| BB-24 | `dbfreeze rm -o -y` | Tersisa `v3`, `v4` | `v3` terhapus; hanya `v4` (terbaru) tersisa. |
| BB-25 | Coba gabung argumen tidak valid (`dbfreeze rm v4 -o`, `dbfreeze rm -b v4 -o`, `dbfreeze rm`) | — | Ditolak dengan pesan error eksklusivitas / usage. |
| BB-26 | `dbfreeze reset -y` | Ada file di `data/`, `config.json` diubah, ada `v4` di `history/` | `data/` kosong, `config.json` kembali `{ "exclude": [] }`, sedangkan `history/v4`, `.gitignore`, `schema.prisma`, `migrations/`, dan DB tetap utuh. |
| BB-27 | `dbfreeze purge -y` | `prisma/dbfreeze/` & baris `.gitignore` ada | Folder `prisma/dbfreeze/` dan baris `.gitignore`-nya dihapus; `schema.prisma`, `migrations/`, dan DB tidak disentuh. |

#### Skenario F — Perpindahan Lintas-Database (MySQL ↔ PostgreSQL ↔ SQLite)
| ID | Input / Aksi | Kondisi Awal | Output & Efek yang Diharapkan |
|---|---|---|---|
| BB-28 | `dbfreeze export` dari MySQL → ubah `schema.prisma` ke `provider = "postgresql"` tanpa menghapus `prisma/migrations/` → `dbfreeze push` | `migration_lock.toml` masih `mysql` | `dbfreeze push` langsung menolak sebelum `prisma migrate deploy` dengan pesan bahwa `migration_lock.toml` terkunci ke `mysql`. |
| BB-29 | Buat ulang `prisma/migrations/` untuk `postgresql`, lalu jalankan `dbfreeze seed --check` dan `dbfreeze seed --dry-run` dari snapshot hasil export MySQL | `data/_schema.prisma` adalah `mysql`, `schema.prisma` adalah `postgresql` | `seed` menampilkan `Warning` lintas-DB (`mysql` → `postgresql`) dan saran cek null byte / FK case-sensitive / `--dry-run`. Jika ada `\u0000` pada string/Json, `validateFile` menolaknya sebelum menyentuh DB. |
| BB-30 | Pada URL MySQL dengan query parameter (`?sslaccept=strict`), jalankan `dbfreeze info` / `export` | `prisma.config.ts` memakai URL ber-query | Menampilkan `Warning` bahwa query parameter URL MySQL tidak diteruskan ke `@prisma/adapter-mariadb`. |

---

### 3.3 Matriks Khusus Antar-Database

Jalankan subset uji inti (BB-03, BB-04, BB-06, BB-14, BB-15, BB-17, BB-19, BB-21, BB-28, BB-29) pada ketiga engine untuk memastikan perbedaan dialek Prisma tertangani:

| Aspek Uji | PostgreSQL (`18.7-1`) | MySQL (`9.7.4`) | SQLite |
|---|---|---|---|
| Adapter | `@prisma/adapter-pg` | `@prisma/adapter-mariadb` | `@prisma/adapter-better-sqlite3` |
| URL di `prisma.config.ts` | `postgresql://...` | `mysql://...` | `file:./dev.db` |
| Array skalar (`String[]`, `Int[]`) | Wajib diuji penuh | Tidak didukung Prisma MySQL (lewati dari schema MySQL) | Tidak didukung Prisma SQLite (lewati dari schema SQLite) |
| `autoincrement()` setelah `seed` | Uji `setval` via `POST /api/users` | Uji `createMany` + `POST` lanjutan | Uji `createMany` + `POST` lanjutan |
| `--dry-run` rollback | Pastikan `setval` tidak ikut jalan & sequence tidak bergeser | Pastikan transaksi `DELETE` + `INSERT` ter-rollback utuh | Pastikan transaksi ter-rollback utuh |
| Batch size parameter | `paramLimit = 30000` | `paramLimit = 30000` | `paramLimit = 900` (aman untuk limit SQLite) |
| Next.js `npm run build` / runtime | Pastikan app Next.js bisa `next build` dan query berjalan tanpa error tipe/BigInt | Sama | Sama |

---

## 4. Kriteria Lolos (Acceptance Criteria)

1. **White-Box**: Seluruh test unit/module (`node --test`) lolos tanpa skip; setiap branch error pada `schema`, `order`, `codec`, `migrate`, `push`, `history`, `seed`, `info`, `runtime`, dan `cli` terpicu sesuai ekspektasi.
2. **Black-Box**: Seluruh skenario BB-01 s.d. BB-30 berjalan sukses pada PostgreSQL `18.7-1` dan MySQL `9.7.4` (serta SQLite untuk skenario inti) dengan proyek Next.js terbaru yang benar-benar membaca dan menulis data ke database sebelum dan sesudah `export` / `migrate` / `checkout` / `seed`.
3. **Integritas Data & Keamanan**: Tidak ada kebocoran transaksi saat `--dry-run` maupun saat error di tengah `seed`; `working data/` tetap `.ndjson` biasa sementara `history/*/data/` terkompresi `.ndjson.gz` dengan verifikasi checksum SHA-256; `rm`, `reset`, dan `purge` tidak menyentuh di luar ruang lingkupnya.
