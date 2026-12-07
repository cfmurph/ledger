# ledger

Double-entry accounting core (phase 1 of a QBO-style app). TypeScript API over Postgres; the ledger rules live in the database.

```sh
pnpm install
pnpm db:up        # Postgres 17 on localhost:5435
pnpm test         # applies migrations, runs the suite against the real DB
pnpm dev          # API on :3000
pnpm db:types     # regenerate apps/api/src/db-types.ts after a migration
```

## Rules the database enforces
- Entries start as drafts. Posting requires ≥ 2 lines that sum to exactly 0 and a date after the tenant's period lock.
- Posted entries and their lines never change. Corrections use `POST /entries/:id/reverse`.
- Money is `numeric(19,4)` and travels as strings (`"249.99"`), never floats. Positive = debit, negative = credit.
- Every request runs as `ledger_app` with `app.tenant_id` set, so row-level security hides other tenants.
- `audit_log` records every change and is append-only.

## API
Every call needs an `x-tenant-id` header (a stand-in for auth until phase 2).

`GET|POST /accounts` · `POST /entries` · `POST /entries/:id/post` · `POST /entries/:id/reverse` · `PUT /period-lock` · `GET /reports/trial-balance` · `GET /reports/pnl?from=&to=` · `GET /reports/balance-sheet?asOf=`
