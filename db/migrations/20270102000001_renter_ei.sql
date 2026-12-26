-- migrate:up
-- CRA treats the shop as the employer, for EI only, of self-employed barbers and hairdressers who rent a chair.
-- ei_applies: off for a renter who does something else (nails, massage).
alter table staff add column ei_applies boolean not null default true;

-- One renter's EI for one month, for the T4 at year end. The money is in the ledger; entry_id is null when nothing was owed.
create table renter_ei (
  id bigint generated always as identity primary key,
  tenant_id bigint not null default app_tenant() references tenants,
  staff_id bigint not null,
  month text not null check (month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  basis text not null check (basis in ('days', 'net')), -- by days worked, or by earnings less expenses
  days int check (days >= 0),
  gross numeric(19, 4) not null check (gross >= 0),
  insurable numeric(19, 4) not null check (insurable >= 0),
  premium numeric(19, 4) not null check (premium >= 0),
  employer_premium numeric(19, 4) not null check (employer_premium >= 0),
  entry_id bigint,
  undone boolean not null default false,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, staff_id) references staff (tenant_id, id),
  foreign key (tenant_id, entry_id) references journal_entries (tenant_id, id)
);
create index on renter_ei (tenant_id, month);

-- What still counts: not undone here, and its entry not reversed in the journal.
create view renter_ei_active with (security_invoker = true) as
select r.* from renter_ei r
where not r.undone and not exists (select 1 from journal_entries v where v.reverses_entry_id = r.entry_id);

alter table renter_ei enable row level security;
create policy tenant_isolation on renter_ei using (tenant_id = app_tenant());
create trigger audit after insert or update or delete on renter_ei for each row execute function audit();
grant select, insert, update (undone) on renter_ei to ledger_app;
grant select on renter_ei_active to ledger_app;

-- migrate:down
drop view renter_ei_active;
drop table renter_ei;
alter table staff drop column ei_applies;
