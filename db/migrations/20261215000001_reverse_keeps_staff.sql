-- migrate:up
-- A reversal mirrors every line, including its barber and description, so refunds net out per barber.
create or replace function reverse_entry(p_entry_id bigint, p_date date default current_date) returns bigint
language plpgsql as $$
declare
  orig journal_entries;
  new_id bigint;
begin
  select * into orig from journal_entries where id = p_entry_id;
  if not found then
    raise exception 'entry % not found', p_entry_id using errcode = 'no_data_found';
  end if;
  if orig.status <> 'posted' then
    raise exception 'entry % is a draft; delete it instead of reversing', orig.id using errcode = 'check_violation';
  end if;
  insert into journal_entries (tenant_id, date, memo, reverses_entry_id, source)
  values (orig.tenant_id, p_date, 'Reversal of entry ' || orig.id, orig.id, orig.source)
  returning id into new_id;
  insert into journal_lines (tenant_id, entry_id, account_id, amount, description, staff_id)
  select tenant_id, new_id, account_id, -amount, description, staff_id from journal_lines where entry_id = orig.id;
  update journal_entries set status = 'posted' where id = new_id;
  return new_id;
end $$;

-- migrate:down
create or replace function reverse_entry(p_entry_id bigint, p_date date default current_date) returns bigint
language plpgsql as $$
declare
  orig journal_entries;
  new_id bigint;
begin
  select * into orig from journal_entries where id = p_entry_id;
  if not found then
    raise exception 'entry % not found', p_entry_id using errcode = 'no_data_found';
  end if;
  if orig.status <> 'posted' then
    raise exception 'entry % is a draft; delete it instead of reversing', orig.id using errcode = 'check_violation';
  end if;
  insert into journal_entries (tenant_id, date, memo, reverses_entry_id)
  values (orig.tenant_id, p_date, 'Reversal of entry ' || orig.id, orig.id)
  returning id into new_id;
  insert into journal_lines (tenant_id, entry_id, account_id, amount)
  select tenant_id, new_id, account_id, -amount from journal_lines where entry_id = orig.id;
  update journal_entries set status = 'posted' where id = new_id;
  return new_id;
end $$;
