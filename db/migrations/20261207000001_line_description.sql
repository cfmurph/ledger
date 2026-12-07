-- migrate:up
alter table journal_lines add column description text;

-- migrate:down
alter table journal_lines drop column description;
