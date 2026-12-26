-- migrate:up
-- Text reminders: the shop turns them on, and each visit records whether its customer agreed to get one.
alter table tenants add column text_reminders boolean not null default false;
grant update (text_reminders) on tenants to ledger_app;
alter table appointments add column text_ok boolean not null default false;

-- A private calendar feed of one person's bookings (SHA-256 of the token in its address). A new link replaces the old one.
alter table staff add column calendar_token_hash text unique;

-- migrate:down
alter table staff drop column calendar_token_hash;
alter table appointments drop column text_ok;
revoke update (text_reminders) on tenants from ledger_app;
alter table tenants drop column text_reminders;
