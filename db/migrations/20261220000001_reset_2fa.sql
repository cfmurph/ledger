-- migrate:up
-- One-time password reset links (only the SHA-256 of the token is kept), valid for an hour.
create table password_resets (
  token_hash text primary key,
  user_id bigint not null references users on delete cascade,
  expires_at timestamptz not null
);

-- Two-step sign-in with an authenticator app (TOTP). shortcut: secrets are stored as-is; encrypt them with a server key before hosting for many shops.
alter table users
  add column totp_secret text,        -- set once two-step sign-in is on
  add column totp_pending text,       -- set during setup, until the first code is confirmed
  add column totp_last_step bigint;   -- the last 30-second step used, so a code can't be replayed

-- migrate:down
alter table users drop column totp_secret, drop column totp_pending, drop column totp_last_step;
drop table password_resets;
