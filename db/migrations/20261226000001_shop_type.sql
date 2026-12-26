-- migrate:up
-- What kind of shop this is: picks the words staff see (barber or stylist). Shops made before this are barber shops.
alter table tenants add column shop_type text not null default 'barber' check (shop_type in ('barber', 'hair_salon'));
grant update (shop_type) on tenants to ledger_app;

-- migrate:down
alter table tenants drop column shop_type;
