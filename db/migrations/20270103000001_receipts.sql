-- migrate:up
-- Photos and PDFs of receipts, kept with the purchase they belong to. The file sits in its own table so lists
-- and the audit log never carry it.
create table receipts (
  id bigint generated always as identity primary key,
  tenant_id bigint not null default app_tenant() references tenants,
  entry_id bigint not null,
  name text not null,
  type text not null check (type in ('image/jpeg', 'image/png', 'image/webp', 'application/pdf')),
  size int not null check (size > 0),
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, entry_id) references journal_entries (tenant_id, id)
);
create index on receipts (entry_id);

create table receipt_files (
  receipt_id bigint primary key,
  tenant_id bigint not null default app_tenant() references tenants,
  data bytea not null,
  foreign key (tenant_id, receipt_id) references receipts (tenant_id, id) on delete cascade
);

-- The supplier's GST number, which the CRA wants on purchases of $100 or more before the GST can be claimed back.
create table purchase_details (
  entry_id bigint primary key,
  tenant_id bigint not null default app_tenant() references tenants,
  supplier_gst text not null check (supplier_gst ~ '^\d{9}(RT\d{4})?$'),
  foreign key (tenant_id, entry_id) references journal_entries (tenant_id, id)
);

alter table receipts enable row level security;
create policy tenant_isolation on receipts using (tenant_id = app_tenant());
alter table receipt_files enable row level security;
create policy tenant_isolation on receipt_files using (tenant_id = app_tenant());
alter table purchase_details enable row level security;
create policy tenant_isolation on purchase_details using (tenant_id = app_tenant());
create trigger audit after insert or update or delete on receipts for each row execute function audit();
create trigger audit after insert or update or delete on purchase_details for each row execute function audit();
grant select, insert, delete on receipts to ledger_app;
grant select, insert, delete on receipt_files to ledger_app;
grant select, insert, update, delete on purchase_details to ledger_app;

-- migrate:down
drop table purchase_details, receipt_files, receipts;
