-- migrate:up
-- One-time backup codes for two-step sign-in, as SHA-256 hashes; each is removed when used.
alter table users add column backup_codes text[] not null default '{}';
-- Two-step secrets are now encrypted (iv.tag.data); any stored before that are cleared, so those users set it up again.
update users set totp_secret = null, totp_pending = null, totp_last_step = null where totp_secret not like '%.%.%' or totp_pending not like '%.%.%';

-- migrate:down
alter table users drop column backup_codes;
