-- migrate:up
-- What each shop pays for Ledger itself, on the platform's own Stripe account. (Its customers' payments are in stripe_account_id's.)
-- ledger_app gets no update grant: only the billing code, outside a shop's session, changes these.
alter table tenants
  add column trial_ends_at timestamptz not null default now() + interval '30 days', -- shops already here get a trial from today
  add column billing_customer_id text unique,
  add column billing_plan text check (billing_plan in ('solo', 'shop')),
  add column billing_status text, -- the Stripe subscription's status, as last read; null: never subscribed
  add column billing_problem_since timestamptz, -- when a paid-up subscription stopped being so
  add column billing_exempt boolean not null default false; -- billed another way (e.g. invoiced by hand), so never restricted

-- migrate:down
alter table tenants drop column trial_ends_at, drop column billing_customer_id, drop column billing_plan, drop column billing_status,
  drop column billing_problem_since, drop column billing_exempt;
