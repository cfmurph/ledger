# ledger

A QBO-style double-entry accounting app: a TypeScript API over Postgres (the ledger rules live in the database) and a React web app.

```sh
pnpm install
pnpm dev          # starts Postgres (PGlite, data in .pglite/dev), migrates, API on :3000, web on http://localhost:5173
pnpm test         # same, on a fresh in-memory database
pnpm db:types     # regenerate apps/api/src/db-types.ts from the migrations
```

No Docker needed: dev and tests run [PGlite](https://pglite.dev), Postgres compiled to WebAssembly, behind a local Postgres socket (`scripts/pglite.mjs`). `psql postgres://postgres:postgres@localhost:5435/postgres` works while `pnpm dev` runs.
PGlite is a single session shared by every client, so the app uses one connection, and a `SET` (or a restore script's header) run from psql changes the app's session too; restart `pnpm dev` afterwards. COPY isn't supported, so load dumps made with `pg_dump --inserts`.
Production needs a real Postgres 17+: set `DATABASE_URL` (and leave `DB_POOL_MAX` unset), then `pnpm db:migrate`.

## Rules the database enforces
- Entries start as drafts. Posting requires ≥ 2 lines that sum to exactly 0 and a date after the tenant's period lock.
- Posted entries and their lines never change. Corrections use `POST /entries/:id/reverse`.
- Money is `numeric(19,4)` and travels as strings (`"249.99"`), never floats. Positive = debit, negative = credit.
- Every request runs as `ledger_app` with `app.tenant_id` set, so row-level security hides other tenants.
- `audit_log` records every change and is append-only.

## API
Every call needs an `x-tenant-id` header (a stand-in for auth until phase 2).

`GET|POST /accounts` · `GET|POST /entries` · `POST /entries/:id/post` · `POST /entries/:id/reverse` · `PUT /period-lock` · `GET /reports/trial-balance` · `GET /reports/pnl?from=&to=` · `GET /reports/monthly?year=` · `GET /reports/balance-sheet?asOf=` · `POST /import/accounts` · `POST /import/entries`

## Importing data
**Import data** in the web app takes several files at once and parses them in the browser; only normalized rows reach the API.

| File | What it brings in |
|---|---|
| CSV, TSV, semicolon/pipe text, Excel (.xlsx/.xls/.ods) | Chart of accounts, opening balances, bank/card transactions, or journal/GL lines; columns auto-map and are remembered per layout |
| OFX / QFX / QBO (Web Connect) | Bank and card transactions, categorized per payee |
| QuickBooks Desktop IIF | Accounts (`!ACCNT`) and transactions (`!TRNS`/`!SPL`) |
| Sage 50 (US) exports | Chart of accounts (numeric type codes) and General Journal (signed amounts) |

Re-importing a file is safe: every entry carries an `external_id`, and ones already in the ledger are skipped. Sample files are in `apps/web/src/import/fixtures/`. The Sage 50 type codes come from Sage's documentation and still need checking against a real export.
