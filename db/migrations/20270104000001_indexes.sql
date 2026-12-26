-- migrate:up
-- Every visit shown on a calendar or in the customer app looks up its sales; without this each lookup reads every shop's sales.
create index on sales (appointment_id) where appointment_id is not null;
-- Reports, the journal and the GST return read one shop's entries by date.
create index on journal_entries (tenant_id, date);

-- migrate:down
drop index sales_appointment_id_idx;
drop index journal_entries_tenant_id_date_idx;
