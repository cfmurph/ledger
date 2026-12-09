-- migrate:up
-- prepay: the service and GST paid in the app before the visit; tip: a tip-only charge after a prepaid visit.
alter table sales add column kind text not null default 'sale' check (kind in ('sale', 'prepay', 'tip'));
-- void: an app payment called off before any money moved (a prepaid visit cancelled mid-payment). Sales are never deleted.
alter table sales drop constraint sales_status_check, add constraint sales_status_check check (status in ('open', 'paid', 'refunded', 'void'));

-- migrate:down
alter table sales drop constraint sales_status_check, add constraint sales_status_check check (status in ('open', 'paid', 'refunded'));
alter table sales drop column kind;
