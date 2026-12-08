-- migrate:up
-- Admins can do everything the owner can; barbers see only their own work.
alter table users drop constraint users_role_check;
alter table users add constraint users_role_check check (role in ('owner', 'admin', 'barber'));

-- migrate:down
delete from users where role = 'admin';
alter table users drop constraint users_role_check;
alter table users add constraint users_role_check check (role in ('owner', 'barber'));
