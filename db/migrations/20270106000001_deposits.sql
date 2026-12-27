-- migrate:up
-- Deposits to book online. A deposit is the customer's money until the visit: it comes off their bill, goes back to them, or is kept.
alter table services add column deposit numeric(19, 4) not null default 0 check (deposit >= 0 and deposit <= price);
-- Cancelling at least this many hours before the visit gives the deposit back.
alter table tenants add column cancel_hours int not null default 24 check (cancel_hours between 0 and 336);
grant update (cancel_hours) on tenants to ledger_app;

-- The terms the customer booked on, so changing the shop's settings doesn't change them.
-- hold_until: the time is only held until the deposit is paid; null once it is, or when none was asked for.
alter table appointments
  add column deposit numeric(19, 4) not null default 0 check (deposit >= 0),
  add column cancel_hours int not null default 0,
  add column hold_until timestamptz;
create index on appointments (hold_until) where hold_until is not null and status = 'booked';

-- kind 'deposit' is the payment itself; kept_entry_id is set while the shop is keeping it (a no-show or a late cancellation).
-- On the bill it goes toward: `deposit` is how much of the total it paid, and deposit_sale_id which one.
alter table sales drop constraint sales_kind_check, add constraint sales_kind_check check (kind in ('sale', 'prepay', 'tip', 'deposit'));
alter table sales
  add column deposit numeric(19, 4) not null default 0,
  add column deposit_sale_id bigint,
  add column kept_entry_id bigint,
  add constraint sales_deposit_check check (deposit >= 0 and deposit <= total and (deposit > 0) = (deposit_sale_id is not null)),
  add foreign key (tenant_id, deposit_sale_id) references sales (tenant_id, id),
  add foreign key (tenant_id, kept_entry_id) references journal_entries (tenant_id, id);
create unique index on sales (deposit_sale_id) where status in ('open', 'paid'); -- a deposit pays toward one bill

-- migrate:down
alter table sales drop column deposit_sale_id, drop column deposit, drop column kept_entry_id;
alter table sales drop constraint sales_kind_check, add constraint sales_kind_check check (kind in ('sale', 'prepay', 'tip'));
alter table appointments drop column hold_until, drop column cancel_hours, drop column deposit;
alter table tenants drop column cancel_hours;
alter table services drop column deposit;
