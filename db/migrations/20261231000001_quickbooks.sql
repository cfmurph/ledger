-- migrate:up
-- QuickBooks Online connections. Tokens are sealed with SECRET_KEY. ledger_app gets no access to any of these:
-- only the QuickBooks code reads them, and it filters by shop itself.
create table qbo_connections (
  tenant_id bigint primary key references tenants on delete cascade,
  realm_id text not null, -- the QuickBooks company
  access_token text not null,
  access_expires_at timestamptz not null,
  refresh_token text not null, -- Intuit replaces it when it's used, so only the latest works
  start_date date not null, -- days before this are never sent
  active boolean not null default false, -- on once someone has checked where each account goes
  error text, -- why the last send stopped; null: fine
  last_sent_at timestamptz,
  created_at timestamptz not null default now()
);

-- A sign-in on its way to Intuit and back, so a stranger's link can't connect their QuickBooks to this shop.
create table qbo_states (
  state_hash text primary key,
  tenant_id bigint not null references tenants on delete cascade,
  start_date date not null,
  expires_at timestamptz not null
);

-- Which QuickBooks account each Ledger account goes to, per company.
create table qbo_accounts (
  tenant_id bigint not null references tenants on delete cascade,
  realm_id text not null,
  account_id bigint not null,
  qbo_id text not null,
  primary key (tenant_id, realm_id, account_id),
  foreign key (tenant_id, account_id) references accounts (tenant_id, id)
);

-- One day's summary. Posted entries never change, so sending each exactly once keeps the two books equal; one posted
-- late, into a day already sent, goes in another batch for that day.
create table qbo_batches (
  id bigint generated always as identity primary key,
  tenant_id bigint not null references tenants on delete cascade,
  realm_id text not null,
  date date not null,
  qbo_id text, -- the journal entry in QuickBooks; null: not sent yet; '': nothing to send (it nets to zero)
  created_at timestamptz not null default now()
);
create index on qbo_batches (tenant_id, realm_id) where qbo_id is null;
create table qbo_batch_entries (
  realm_id text not null,
  entry_id bigint not null references journal_entries,
  batch_id bigint not null references qbo_batches on delete cascade,
  primary key (realm_id, entry_id)
);
create index on qbo_batch_entries (batch_id);

-- migrate:down
drop table qbo_batch_entries, qbo_batches, qbo_accounts, qbo_states, qbo_connections;
