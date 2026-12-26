-- migrate:up
-- Every request switches to ledger_app. Superusers can do that anyway, but managed databases (Amazon RDS) don't give you
-- one, and since Postgres 16 creating a role no longer lets you switch to it.
grant ledger_app to current_user with inherit false, set true;

-- migrate:down
revoke ledger_app from current_user;
