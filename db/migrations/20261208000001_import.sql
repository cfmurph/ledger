-- migrate:up
-- external_id: the source system's id for an imported entry (OFX FITID, file reference, row hash). Re-imports skip it.
alter table journal_entries
  add column external_id text,
  add column source text not null default 'manual',
  add constraint journal_entries_external_id_key unique (tenant_id, external_id);

-- migrate:down
alter table journal_entries
  drop constraint journal_entries_external_id_key,
  drop column external_id,
  drop column source;
