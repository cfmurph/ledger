-- migrate:up
-- The caller's one-time key: a retry after a lost reply can't record the same sale or delivery twice.
alter table sales add column key uuid, add unique (tenant_id, key);
alter table stock_moves add column key uuid, add unique (tenant_id, key);

-- Sign-in codes emailed to an address since window_start, so asking for new codes can't buy endless guesses.
alter table customer_codes add column sent int not null default 1, add column window_start timestamptz not null default now();

-- migrate:down
alter table customer_codes drop column sent, drop column window_start;
alter table stock_moves drop column key;
alter table sales drop column key;
