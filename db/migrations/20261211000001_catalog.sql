-- migrate:up
create table staff (
  id bigint generated always as identity primary key,
  tenant_id bigint not null default app_tenant() references tenants,
  name text not null,
  pay_type text not null check (pay_type in ('commission', 'booth_rent', 'hourly')),
  commission_pct numeric(5, 2) not null default 0 check (commission_pct between 0 and 100),
  rent_amount numeric(19, 4) not null default 0 check (rent_amount >= 0), -- per month
  active boolean not null default true,
  unique (tenant_id, id)
);

-- shortcut: one shift per barber per weekday; add a shift id if barbers split days.
create table staff_hours (
  tenant_id bigint not null default app_tenant(),
  staff_id bigint not null,
  weekday smallint not null check (weekday between 0 and 6), -- 0 = Sunday
  start_time time not null,
  end_time time not null check (end_time > start_time),
  primary key (staff_id, weekday),
  foreign key (tenant_id, staff_id) references staff (tenant_id, id) on delete cascade
);

create table services (
  id bigint generated always as identity primary key,
  tenant_id bigint not null default app_tenant() references tenants,
  name text not null,
  minutes int not null check (minutes between 5 and 600),
  price numeric(19, 4) not null check (price >= 0),
  taxable boolean not null default false,
  active boolean not null default true,
  unique (tenant_id, id)
);

create table products (
  id bigint generated always as identity primary key,
  tenant_id bigint not null default app_tenant() references tenants,
  sku text,
  name text not null,
  price numeric(19, 4) not null check (price >= 0),
  taxable boolean not null default true,
  avg_cost numeric(19, 4) not null default 0 check (avg_cost >= 0),
  reorder_at int not null default 0 check (reorder_at >= 0),
  active boolean not null default true,
  unique (tenant_id, id),
  unique (tenant_id, sku)
);

-- A barber's login is tied to their staff row, so they see their own calendar and pay.
alter table users add column staff_id bigint;
alter table users add foreign key (tenant_id, staff_id) references staff (tenant_id, id);

do $$
declare t text;
begin
  foreach t in array array['staff', 'staff_hours', 'services', 'products'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = app_tenant())', t);
    execute format('grant select, insert, update, delete on %I to ledger_app', t);
    execute format('create trigger audit after insert or update or delete on %I for each row execute function audit()', t);
  end loop;
end $$;

-- migrate:down
alter table users drop column staff_id;
drop table products, services, staff_hours, staff;
