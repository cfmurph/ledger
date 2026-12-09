-- migrate:up
-- Sales paid before sales.commission existed: copy each one's commission from its journal entry (account 6200),
-- so the shop's cut so far this month is right for barbers with a monthly cap.
update sales s set commission = c.amount
from (select l.entry_id, sum(l.amount) as amount from journal_lines l join accounts a on a.id = l.account_id where a.code = '6200' group by l.entry_id) c
where c.entry_id = s.entry_id and s.commission = 0;

-- migrate:down
select 1;
