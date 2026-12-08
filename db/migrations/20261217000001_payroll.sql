-- migrate:up
alter table staff add column hourly_rate numeric(19, 4) not null default 0 check (hourly_rate >= 0);

-- One employee pay: gross and the source deductions the owner entered (from CRA's PDOC), for T4 totals.
create table pay_runs (
  id bigint generated always as identity primary key,
  tenant_id bigint not null default app_tenant() references tenants,
  staff_id bigint not null,
  date date not null,
  hours numeric(9, 2) not null default 0,
  wages numeric(19, 4) not null default 0,   -- hours × rate
  earnings numeric(19, 4) not null default 0, -- commission and tips owed, cleared by this pay
  gross numeric(19, 4) not null check (gross > 0),
  cpp numeric(19, 4) not null default 0,
  cpp2 numeric(19, 4) not null default 0,
  ei numeric(19, 4) not null default 0,
  tax numeric(19, 4) not null default 0,
  employer_cpp numeric(19, 4) not null default 0,
  employer_ei numeric(19, 4) not null default 0,
  net numeric(19, 4) not null check (net >= 0),
  entry_id bigint not null,
  check (gross = wages + earnings and net = gross - cpp - cpp2 - ei - tax),
  foreign key (tenant_id, staff_id) references staff (tenant_id, id)
);
create index on pay_runs (staff_id, date);
create trigger append_only before update or delete on pay_runs for each row execute function reject_change();
alter table pay_runs enable row level security;
create policy tenant_isolation on pay_runs using (tenant_id = app_tenant());
create trigger audit after insert or update or delete on pay_runs for each row execute function audit();
grant select, insert on pay_runs to ledger_app;

-- migrate:down
drop table pay_runs;
alter table staff drop column hourly_rate;
