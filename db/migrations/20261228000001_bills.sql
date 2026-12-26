-- migrate:up
-- Bills to pay later. What's owed and paid lives in the ledger: entry_id books the bill, paid_entry_id its payment,
-- and reversing either one voids the bill or reopens it. bill_status reads that back, so the two can't disagree.
create table bills (
  id bigint generated always as identity primary key,
  tenant_id bigint not null default app_tenant() references tenants,
  vendor text not null,
  memo text,
  account_id bigint not null,
  amount numeric(19, 4) not null check (amount > 0), -- before GST
  gst numeric(19, 4) not null default 0 check (gst >= 0),
  bill_date date not null,
  due_date date not null check (due_date >= bill_date),
  entry_id bigint not null,
  paid_entry_id bigint,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, account_id) references accounts (tenant_id, id),
  foreign key (tenant_id, entry_id) references journal_entries (tenant_id, id),
  foreign key (tenant_id, paid_entry_id) references journal_entries (tenant_id, id)
);
create index on bills (tenant_id, due_date);

create view bill_status with (security_invoker = true) as
select b.id as bill_id,
       case when v.id is not null then 'void'
            when b.paid_entry_id is not null and u.id is null then 'paid'
            else 'open' end as status,
       p.date as paid_on
from bills b
left join journal_entries v on v.reverses_entry_id = b.entry_id
left join journal_entries p on p.id = b.paid_entry_id
left join journal_entries u on u.reverses_entry_id = b.paid_entry_id;

alter table bills enable row level security;
create policy tenant_isolation on bills using (tenant_id = app_tenant());
create trigger audit after insert or update or delete on bills for each row execute function audit();
grant select, insert, update on bills to ledger_app;
grant select on bill_status to ledger_app;

-- migrate:down
drop view bill_status;
drop table bills;
