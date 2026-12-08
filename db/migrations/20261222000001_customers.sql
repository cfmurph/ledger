-- migrate:up
-- Customer accounts span shops, so like users they sit outside row-level security; every query filters by customer.
create table customers (
  id bigint generated always as identity primary key,
  email text not null unique check (email = lower(email)),
  name text,
  phone text,
  stripe_customer_id text,
  created_at timestamptz not null default now()
);

-- Emailed sign-in codes (SHA-256 of the code); one per email, 10 minutes, 5 tries.
create table customer_codes (
  email text primary key,
  code_hash text not null,
  expires_at timestamptz not null,
  attempts int not null default 0
);

create table customer_sessions (
  token_hash text primary key,
  customer_id bigint not null references customers on delete cascade,
  expires_at timestamptz not null
);

-- The shops a customer has added (by link or QR code, or by booking).
create table customer_shops (
  customer_id bigint not null references customers on delete cascade,
  tenant_id bigint not null references tenants on delete cascade,
  added_at timestamptz not null default now(),
  primary key (customer_id, tenant_id)
);

-- Deleting an account keeps the shop's bookings and sales (with the name as typed), unlinked.
alter table appointments add column customer_id bigint references customers on delete set null;
alter table sales add column customer_id bigint references customers on delete set null;
create index on appointments (customer_id) where customer_id is not null;
create index on sales (customer_id) where customer_id is not null;

-- migrate:down
alter table sales drop column customer_id;
alter table appointments drop column customer_id;
drop table customer_shops, customer_sessions, customer_codes, customers;
