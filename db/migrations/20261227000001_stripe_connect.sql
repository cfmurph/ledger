-- migrate:up
-- Each shop takes card payments into its own Stripe account (Connect, direct charges).
alter table tenants
  add column stripe_account_id text unique,
  add column stripe_ready boolean not null default false; -- Stripe has approved the account to charge cards
grant update (stripe_account_id, stripe_ready) on tenants to ledger_app;
-- Readers registered before this belong to the platform's account and can't take payments for a shop's.
update tenants set stripe_location_id = null, stripe_reader_id = null;

-- The Stripe account a payment was made in; null: the platform's own, from before shops had theirs.
alter table sales add column stripe_account_id text;

-- A customer has a separate Stripe customer (and saved cards) in each shop's account. Outside row-level security, like customers.
create table customer_stripe (
  customer_id bigint not null references customers on delete cascade,
  stripe_account_id text not null,
  stripe_customer_id text not null,
  primary key (customer_id, stripe_account_id)
);

-- migrate:down
drop table customer_stripe;
alter table sales drop column stripe_account_id;
alter table tenants drop column stripe_ready, drop column stripe_account_id;
