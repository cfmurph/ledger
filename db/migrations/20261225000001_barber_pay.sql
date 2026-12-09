-- migrate:up
-- The shop's monthly cap on its cut of a commission barber's services; past it the barber keeps 100% until the 1st.
alter table staff add column commission_cap numeric(19, 4) check (commission_cap >= 0);
-- The barber's commission on a paid sale, so the shop's cut so far this month is a sum.
alter table sales add column commission numeric(19, 4) not null default 0;
-- E-transfer: paid on the spot into the bank account.
alter table sales drop constraint sales_method_check, add constraint sales_method_check check (method in ('cash', 'card', 'etransfer'));
-- Bi-weekly pay: the first day of any pay period. Null: no schedule.
alter table tenants add column pay_period_start date;
grant update (pay_period_start) on tenants to ledger_app;

-- migrate:down
alter table tenants drop column pay_period_start;
alter table sales drop constraint sales_method_check, add constraint sales_method_check check (method in ('cash', 'card'));
alter table sales drop column commission;
alter table staff drop column commission_cap;
