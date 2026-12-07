-- migrate:up

-- The API runs every request as this role, so row-level security applies.
do $$ begin create role ledger_app nologin; exception when duplicate_object then null; end $$;

-- The current request's tenant. Errors if unset, so a missing tenant fails closed.
create function app_tenant() returns bigint language sql stable
  as $$ select current_setting('app.tenant_id')::bigint $$;

create table tenants (
  id bigint generated always as identity primary key,
  name text not null
);

create type account_type as enum ('asset', 'liability', 'equity', 'income', 'expense');

create table accounts (
  id bigint generated always as identity primary key,
  tenant_id bigint not null default app_tenant() references tenants,
  code text not null,
  name text not null,
  type account_type not null,
  parent_id bigint,
  unique (tenant_id, code),
  unique (tenant_id, id),
  foreign key (tenant_id, parent_id) references accounts (tenant_id, id)
);

create table journal_entries (
  id bigint generated always as identity primary key,
  tenant_id bigint not null default app_tenant() references tenants,
  date date not null,
  memo text,
  status text not null default 'draft' check (status in ('draft', 'posted')),
  posted_at timestamptz,
  reverses_entry_id bigint,
  unique (tenant_id, id),
  foreign key (tenant_id, reverses_entry_id) references journal_entries (tenant_id, id)
);
create unique index one_reversal_per_entry on journal_entries (reverses_entry_id);

-- Positive amount = debit, negative = credit. Composite FKs keep lines inside one tenant.
create table journal_lines (
  id bigint generated always as identity primary key,
  tenant_id bigint not null default app_tenant(),
  entry_id bigint not null,
  account_id bigint not null,
  amount numeric(19, 4) not null check (amount <> 0),
  foreign key (tenant_id, entry_id) references journal_entries (tenant_id, id) on delete cascade,
  foreign key (tenant_id, account_id) references accounts (tenant_id, id)
);
create index on journal_lines (entry_id);
create index on journal_lines (account_id);

-- Nothing dated on or before locked_through can be posted.
create table period_locks (
  tenant_id bigint primary key default app_tenant() references tenants,
  locked_through date not null
);

create table audit_log (
  id bigint generated always as identity primary key,
  tenant_id bigint not null references tenants,
  actor text,
  action text not null,
  entity text not null,
  entity_id bigint,
  data jsonb not null,
  at timestamptz not null default now()
);

-- Entries are born as drafts; posting checks balance and the period lock; posted entries never change.
create function journal_entries_guard() returns trigger language plpgsql as $$
declare
  total numeric;
  n int;
  lock_date date;
begin
  if tg_op = 'INSERT' then
    if new.status <> 'draft' then
      raise exception 'entries must be created as drafts' using errcode = 'check_violation';
    end if;
    new.posted_at := null;
    return new;
  end if;

  if old.status = 'posted' then
    raise exception 'entry % is posted and cannot be changed; reverse it instead', old.id
      using errcode = 'check_violation';
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;

  if new.status = 'posted' then
    select coalesce(sum(amount), 0), count(*) into total, n from journal_lines where entry_id = new.id;
    if n < 2 then
      raise exception 'entry % needs at least two lines', new.id using errcode = 'check_violation';
    end if;
    if total <> 0 then
      raise exception 'entry % is unbalanced by %', new.id, total using errcode = 'check_violation';
    end if;
    select locked_through into lock_date from period_locks where tenant_id = new.tenant_id;
    if new.date <= lock_date then
      raise exception 'period is locked through %', lock_date using errcode = 'check_violation';
    end if;
    new.posted_at := now();
  end if;
  return new;
end $$;
create trigger guard before insert or update or delete on journal_entries
  for each row execute function journal_entries_guard();

create function journal_lines_guard() returns trigger language plpgsql as $$
begin
  -- Share-lock the parent so a line can't slip in while another transaction posts the entry.
  perform 1 from journal_entries where id in (old.entry_id, new.entry_id) for share;
  if exists (select 1 from journal_entries where id in (old.entry_id, new.entry_id) and status = 'posted') then
    raise exception 'lines of a posted entry cannot be changed' using errcode = 'check_violation';
  end if;
  return coalesce(new, old);
end $$;
create trigger guard before insert or update or delete on journal_lines
  for each row execute function journal_lines_guard();

create function audit() returns trigger language plpgsql as $$
declare
  r jsonb := to_jsonb(case when tg_op = 'DELETE' then old else new end);
begin
  insert into audit_log (tenant_id, actor, action, entity, entity_id, data)
  values ((r ->> 'tenant_id')::bigint, current_setting('app.actor', true), lower(tg_op),
          tg_table_name, (r ->> 'id')::bigint, r);
  return null;
end $$;
create trigger audit after insert or update or delete on accounts for each row execute function audit();
create trigger audit after insert or update or delete on journal_entries for each row execute function audit();
create trigger audit after insert or update or delete on journal_lines for each row execute function audit();
create trigger audit after insert or update or delete on period_locks for each row execute function audit();

create function reject_change() returns trigger language plpgsql as $$
begin
  raise exception '% is append-only', tg_table_name;
end $$;
create trigger append_only before update or delete on audit_log
  for each row execute function reject_change();

-- The only way to correct a posted entry: post its mirror image.
create function reverse_entry(p_entry_id bigint, p_date date default current_date) returns bigint
language plpgsql as $$
declare
  orig journal_entries;
  new_id bigint;
begin
  select * into orig from journal_entries where id = p_entry_id;
  if not found then
    raise exception 'entry % not found', p_entry_id using errcode = 'no_data_found';
  end if;
  if orig.status <> 'posted' then
    raise exception 'entry % is a draft; delete it instead of reversing', orig.id using errcode = 'check_violation';
  end if;
  insert into journal_entries (tenant_id, date, memo, reverses_entry_id)
  values (orig.tenant_id, p_date, 'Reversal of entry ' || orig.id, orig.id)
  returning id into new_id;
  insert into journal_lines (tenant_id, entry_id, account_id, amount)
  select tenant_id, new_id, account_id, -amount from journal_lines where entry_id = orig.id;
  update journal_entries set status = 'posted' where id = new_id;
  return new_id;
end $$;

-- Reports read posted entries only. security_invoker makes the view obey row-level security.
create view trial_balance with (security_invoker = true) as
select a.id as account_id, a.code, a.name, a.type,
       coalesce(sum(l.amount) filter (where l.amount > 0), 0.0000) as debit,
       coalesce(-sum(l.amount) filter (where l.amount < 0), 0.0000) as credit
from accounts a
left join (journal_lines l join journal_entries e on e.id = l.entry_id and e.status = 'posted')
  on l.account_id = a.id
group by a.id
order by a.code;

-- Amounts in natural sign: income and expenses both positive.
create function profit_and_loss(p_from date, p_to date)
returns table (account_id bigint, code text, name text, type account_type, amount numeric)
language sql stable as $$
  select a.id, a.code, a.name, a.type,
         case when a.type = 'income' then -sum(l.amount) else sum(l.amount) end
  from journal_lines l
  join journal_entries e on e.id = l.entry_id and e.status = 'posted'
  join accounts a on a.id = l.account_id
  where a.type in ('income', 'expense') and e.date between p_from and p_to
  group by a.id
  order by a.code
$$;

-- Natural sign; all-time net income shows as a "Retained earnings" line so the sheet balances.
create function balance_sheet(p_as_of date)
returns table (account_id bigint, code text, name text, type account_type, amount numeric)
language sql stable as $$
  with posted as (
    select l.account_id, l.amount
    from journal_lines l
    join journal_entries e on e.id = l.entry_id and e.status = 'posted' and e.date <= p_as_of
  )
  select a.id, a.code, a.name, a.type,
         case when a.type = 'asset' then sum(p.amount) else -sum(p.amount) end
  from posted p join accounts a on a.id = p.account_id
  where a.type in ('asset', 'liability', 'equity')
  group by a.id
  union all
  select null, null, 'Retained earnings', 'equity', coalesce(-sum(p.amount), 0.0000)
  from posted p join accounts a on a.id = p.account_id
  where a.type in ('income', 'expense')
  order by 4, 2
$$;

alter table tenants enable row level security;
create policy tenant_isolation on tenants using (id = app_tenant());
alter table accounts enable row level security;
create policy tenant_isolation on accounts using (tenant_id = app_tenant());
alter table journal_entries enable row level security;
create policy tenant_isolation on journal_entries using (tenant_id = app_tenant());
alter table journal_lines enable row level security;
create policy tenant_isolation on journal_lines using (tenant_id = app_tenant());
alter table period_locks enable row level security;
create policy tenant_isolation on period_locks using (tenant_id = app_tenant());
alter table audit_log enable row level security;
create policy tenant_isolation on audit_log using (tenant_id = app_tenant());

grant select on tenants to ledger_app;
grant select, insert, update, delete on accounts, journal_entries, journal_lines, period_locks to ledger_app;
grant select, insert on audit_log to ledger_app;
grant select on trial_balance to ledger_app;

-- migrate:down

drop view trial_balance;
drop table audit_log, period_locks, journal_lines, journal_entries, accounts, tenants;
drop function balance_sheet, profit_and_loss, reverse_entry, reject_change, audit,
  journal_lines_guard, journal_entries_guard, app_tenant;
drop type account_type;
