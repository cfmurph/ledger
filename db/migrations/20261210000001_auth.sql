-- migrate:up
-- Shop settings live on the tenant. slug is the public booking link (/book.html#<slug>).
alter table tenants
  add column slug text unique,
  add column timezone text not null default 'UTC',
  add column sales_tax_rate numeric(7, 5) not null default 0 check (sales_tax_rate >= 0 and sales_tax_rate < 1);
grant update (name, timezone, sales_tax_rate) on tenants to ledger_app;

-- Logins. Read only by the API's own connection (before a tenant is known), never granted to ledger_app.
create table users (
  id bigint generated always as identity primary key,
  tenant_id bigint not null references tenants,
  email text not null unique check (email = lower(email)),
  password_hash text not null,
  role text not null check (role in ('owner', 'barber'))
);

-- token_hash = sha256 of the cookie value, so a leaked table can't be replayed as sessions.
create table sessions (
  token_hash text primary key,
  user_id bigint not null references users on delete cascade,
  expires_at timestamptz not null
);
create index on sessions (user_id);

-- migrate:down
drop table sessions, users;
revoke update (name, timezone, sales_tax_rate) on tenants from ledger_app;
alter table tenants drop column slug, drop column timezone, drop column sales_tax_rate;
