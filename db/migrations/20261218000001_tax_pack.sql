-- migrate:up
-- Which T2125 line an account's balance goes on (null = not yet mapped).
alter table accounts add column tax_line text check (tax_line ~ '^\d{4}$');
-- Only shops (tenants with a sign-in) use the standard shop chart these codes belong to.
update accounts set tax_line = case code
  when '4000' then '8000' when '4100' then '8000' when '4200' then '8230'
  when '5000' then '8518' when '6400' then '8518'
  when '6100' then '8710' when '6200' then '9060' when '6300' then '9060' when '6310' then '9060'
  when '6500' then '8910' when '6600' then '9270' when '6700' then '9270'
end
where tenant_id in (select tenant_id from users) and code in ('4000', '4100', '4200', '5000', '6400', '6100', '6200', '6300', '6310', '6500', '6600', '6700');

-- Each partner's share of the business from a date on; the set with the latest date on or before a day applies that day.
create table partner_shares (
  tenant_id bigint not null default app_tenant() references tenants,
  effective_from date not null,
  name text not null check (length(name) between 1 and 100),
  share numeric(5, 2) not null check (share > 0 and share <= 100),
  primary key (tenant_id, effective_from, name)
);
alter table partner_shares enable row level security;
create policy tenant_isolation on partner_shares using (tenant_id = app_tenant());
create trigger audit after insert or update or delete on partner_shares for each row execute function audit();
grant select, insert, delete on partner_shares to ledger_app;

-- migrate:down
drop table partner_shares;
alter table accounts drop column tax_line;
