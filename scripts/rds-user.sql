-- For compose.yaml: a database user with the rights Amazon RDS gives, not a superuser, so permission mistakes show up here first.
create role ledger login createrole createdb password 'ledger';
create database ledger owner ledger;
