-- migrate:up
create table appointments (
  id bigint generated always as identity primary key,
  tenant_id bigint not null default app_tenant() references tenants,
  staff_id bigint not null,
  service_id bigint not null,
  starts_at timestamptz not null,
  ends_at timestamptz not null check (ends_at > starts_at),
  customer_name text not null,
  phone text not null,
  email text,
  status text not null default 'booked' check (status in ('booked', 'cancelled', 'done', 'no_show')),
  cancel_token_hash text unique, -- sha256 of the customer's cancel link token
  sale_id bigint,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, staff_id) references staff (tenant_id, id),
  foreign key (tenant_id, service_id) references services (tenant_id, id),
  foreign key (tenant_id, sale_id) references sales (tenant_id, id)
);
create index on appointments (staff_id, starts_at);

alter table sales add column appointment_id bigint;
alter table sales add foreign key (tenant_id, appointment_id) references appointments (tenant_id, id);

alter table appointments enable row level security;
create policy tenant_isolation on appointments using (tenant_id = app_tenant());
create trigger audit after insert or update or delete on appointments for each row execute function audit();
grant select, insert, update on appointments to ledger_app;

-- migrate:down
alter table sales drop column appointment_id;
drop table appointments;
