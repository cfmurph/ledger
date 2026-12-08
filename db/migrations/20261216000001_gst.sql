-- migrate:up
-- GST registration and reporting period; haircuts are GST-taxable, so services default to taxable.
alter table tenants
  add column gst_number text check (gst_number ~ '^\d{9}RT\d{4}$'),
  add column gst_period text not null default 'quarterly' check (gst_period in ('monthly', 'quarterly', 'annual'));
grant update (gst_number, gst_period) on tenants to ledger_app;
alter table services alter column taxable set default true;

-- migrate:down
alter table services alter column taxable set default false;
alter table tenants drop column gst_number, drop column gst_period;
