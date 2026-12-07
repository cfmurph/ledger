// QuickBooks Desktop IIF: tab-separated; a '!' row names the columns for the rows of that type that follow.
import { accountType } from './mapping';
import { contentIds, type DraftEntry, type Issue, type NewAccount } from './build';
import { parseAmount, parseDate } from './normalize';

export type Iif = { kind: 'iif'; format: string; accounts: NewAccount[]; entries: DraftEntry[]; issues: Issue[] };

export const isIif = (text: string) => /^!(TRNS|ACCNT|SPL|HDR)\t/m.test(text.slice(0, 4000));

export function parseIif(text: string): Iif {
  const heads: Record<string, string[]> = {};
  const accounts: NewAccount[] = [];
  const entries: DraftEntry[] = [];
  const issues: Issue[] = [];
  let cur: (DraftEntry & { bad?: boolean }) | undefined;

  text.split(/\r?\n/).forEach((line, i) => {
    const row = i + 1;
    const cells = line.split('\t');
    const tag = cells[0].trim().toUpperCase();
    if (!tag) return;
    if (tag.startsWith('!')) return void (heads[tag.slice(1)] = cells.map((c) => c.trim().toUpperCase()));
    const get = (k: string) => (cells[heads[tag]?.indexOf(k) ?? -1] ?? '').trim().replace(/^"(.*)"$/, '$1');

    if (tag === 'ACCNT') {
      const type = accountType(get('ACCNTTYPE'));
      if (type) accounts.push({ code: get('ACCNUM') || `IIF-${accounts.length + 1}`, name: get('NAME'), type });
      else if (get('ACCNTTYPE') !== 'NONPOSTING') issues.push({ row, message: `Unknown account type “${get('ACCNTTYPE')}”.` });
    } else if (tag === 'TRNS' || tag === 'SPL') {
      if (tag === 'TRNS') {
        const date = parseDate(get('DATE'), 'mdy');
        cur = { row, date: date ?? '', memo: get('MEMO') || get('NAME') || undefined, externalId: '', lines: [], bad: !date };
        if (!date) issues.push({ row, message: `Unreadable date “${get('DATE')}”.` });
      }
      if (!cur) return issues.push({ row, message: 'Split line outside a transaction.' });
      const amount = parseAmount(get('AMOUNT'));
      if (amount === null) {
        cur.bad = true;
        return issues.push({ row, message: 'Amount isn’t a number.' });
      }
      cur.lines.push({ ref: get('ACCNT'), amount, description: get('MEMO') || undefined });
    } else if (tag === 'ENDTRNS' && cur) {
      const { bad, ...entry } = cur;
      if (!bad) entries.push(entry);
      cur = undefined;
    }
  });
  if (cur) issues.push({ row: cur.row, message: 'Transaction is missing ENDTRNS.' });
  // IIF has no stable transaction id, so entries are keyed by content, like bank rows without one.
  const ids = contentIds(entries.map((e) => JSON.stringify([e.date, e.lines])));
  return { kind: 'iif', format: 'QuickBooks IIF', accounts, entries: entries.map((e, i) => ({ ...e, externalId: `iif:${ids[i]}` })), issues };
}
