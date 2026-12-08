-- migrate:up
-- shortcut: one Stripe account per deployment (shops told apart by their sales); move to Stripe Connect when a second shop signs up.
alter table tenants
  add column stripe_location_id text,
  add column stripe_reader_id text;
grant update (stripe_location_id, stripe_reader_id) on tenants to ledger_app;

-- The card payment behind a card sale; webhooks find the sale (and its shop) by it.
alter table sales add column stripe_pi text unique;

-- migrate:down
alter table sales drop column stripe_pi;
revoke update (stripe_location_id, stripe_reader_id) on tenants from ledger_app;
alter table tenants drop column stripe_location_id, drop column stripe_reader_id;
