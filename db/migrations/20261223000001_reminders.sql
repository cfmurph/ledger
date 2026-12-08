-- migrate:up
alter table appointments add column reminded_at timestamptz;

-- Expo push tokens from the phone app, one per device, tied to the session that registered it: signing out stops the pushes.
create table push_tokens (
  token text primary key,
  customer_id bigint not null references customers on delete cascade,
  session_hash text not null references customer_sessions (token_hash) on delete cascade,
  platform text not null check (platform in ('ios', 'android')),
  updated_at timestamptz not null default now()
);

-- migrate:down
drop table push_tokens;
alter table appointments drop column reminded_at;
