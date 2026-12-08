-- migrate:up
-- Which barber a ledger line belongs to (tips, commission, booth-renter sales), for barber statements.
alter table journal_lines add column staff_id bigint;
alter table journal_lines add foreign key (tenant_id, staff_id) references staff (tenant_id, id);

create table sales (
  id bigint generated always as identity primary key,
  tenant_id bigint not null default app_tenant() references tenants,
  date date not null, -- the shop's local date
  staff_id bigint not null,
  customer text,
  subtotal numeric(19, 4) not null,
  tax numeric(19, 4) not null,
  tip numeric(19, 4) not null check (tip >= 0),
  total numeric(19, 4) not null check (total > 0),
  method text not null check (method in ('cash', 'card')),
  status text not null default 'open' check (status in ('open', 'paid', 'refunded')),
  entry_id bigint,
  refund_entry_id bigint,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, staff_id) references staff (tenant_id, id),
  foreign key (tenant_id, entry_id) references journal_entries (tenant_id, id),
  foreign key (tenant_id, refund_entry_id) references journal_entries (tenant_id, id)
);
create index on sales (tenant_id, date);

-- Prices are copied from the catalog at the time of sale.
create table sale_lines (
  id bigint generated always as identity primary key,
  tenant_id bigint not null default app_tenant(),
  sale_id bigint not null,
  service_id bigint,
  product_id bigint,
  name text not null,
  qty int not null check (qty > 0),
  unit_price numeric(19, 4) not null,
  amount numeric(19, 4) not null,
  taxable boolean not null,
  unit_cost numeric(19, 4), -- products: average cost when sold
  check (num_nonnulls(service_id, product_id) = 1),
  foreign key (tenant_id, sale_id) references sales (tenant_id, id) on delete cascade,
  foreign key (tenant_id, service_id) references services (tenant_id, id),
  foreign key (tenant_id, product_id) references products (tenant_id, id)
);
create index on sale_lines (sale_id);

-- Every change in stock. On hand = sum(qty); nothing stored that can drift.
create table stock_moves (
  id bigint generated always as identity primary key,
  tenant_id bigint not null default app_tenant(),
  product_id bigint not null,
  date date not null,
  qty int not null check (qty <> 0),
  unit_cost numeric(19, 4) not null,
  kind text not null check (kind in ('receive', 'sale', 'count', 'refund')),
  sale_id bigint,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, product_id) references products (tenant_id, id),
  foreign key (tenant_id, sale_id) references sales (tenant_id, id)
);
create index on stock_moves (product_id);
create trigger append_only before update or delete on stock_moves for each row execute function reject_change();

create view product_stock with (security_invoker = true) as
select p.id as product_id, coalesce(sum(m.qty), 0)::int as on_hand
from products p left join stock_moves m on m.product_id = p.id
group by p.id;

do $$
declare t text;
begin
  foreach t in array array['sales', 'sale_lines', 'stock_moves'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = app_tenant())', t);
    execute format('create trigger audit after insert or update or delete on %I for each row execute function audit()', t);
  end loop;
end $$;
grant select, insert, update on sales, sale_lines to ledger_app;
grant select, insert on stock_moves to ledger_app;
grant select on product_stock to ledger_app;

-- migrate:down
drop view product_stock;
drop table stock_moves, sale_lines, sales;
alter table journal_lines drop column staff_id;
