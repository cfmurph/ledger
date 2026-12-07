// Mapped rows → accounts or draft entries, with a problem list. Pure, so every rule is testable.
import type { Account, AccountType } from '../api';
import { fromUnits, toUnits } from '../money';
import type { Mapping } from './mapping';
import { accountType } from './mapping';
import { parseAmount, parseDate, type DateFormat } from './normalize';
import type { Table } from './readers';

export type Issue = { row: number; message: string };
export type NewAccount = { code: string; name: string; type: AccountType };
/** `ref` is account text from the file, or 'id:123' for an account already chosen. */
export type DraftLine = { ref: string; amount: string; description?: string; natural?: boolean };
export type DraftEntry = { row: number; date: string; memo?: string; externalId: string; lines: DraftLine[]; offsetRef?: string };
export type Options = { dateFormat: DateFormat; decimalComma: boolean; date: string };

export const OPENING_EQUITY: NewAccount = { code: '3900', name: 'Opening Balance Equity', type: 'equity' };

const cell = (r: string[], m: Mapping, k: string) => (m[k] === undefined ? '' : (r[m[k]!] ?? '').trim());

export function buildAccounts(t: Table, m: Mapping) {
  const accounts: NewAccount[] = [];
  const issues: Issue[] = [];
  t.rows.forEach((r, i) => {
    const [code, name, rawType] = [cell(r, m, 'code'), cell(r, m, 'name'), cell(r, m, 'type')];
    const type = accountType(rawType);
    if (!code || !name) issues.push({ row: i + 1, message: 'Missing account number or name.' });
    else if (!type) issues.push({ row: i + 1, message: `Unknown account type “${rawType}”.` });
    else accounts.push({ code, name, type });
  });
  return { accounts, issues };
}

/** Debit/credit columns win over a signed amount column; blank cells count as zero. */
function signedAmount(r: string[], m: Mapping, amountKey: string, o: Options): string | null | 'blank' {
  const [d, c, a] = [cell(r, m, 'debit'), cell(r, m, 'credit'), cell(r, m, amountKey)];
  if (d || c) {
    const dv = d ? parseAmount(d, o.decimalComma) : '0';
    const cv = c ? parseAmount(c, o.decimalComma) : '0';
    if (dv === null || cv === null) return null;
    return fromUnits(toUnits(dv)! - toUnits(cv)!);
  }
  if (!a) return 'blank';
  return parseAmount(a, o.decimalComma);
}

/** One entry on `o.date`, balanced against Opening Balance Equity when finalized. */
export function buildOpening(t: Table, m: Mapping, o: Options) {
  const issues: Issue[] = [];
  const lines: DraftLine[] = [];
  t.rows.forEach((r, i) => {
    const ref = cell(r, m, 'account');
    const usesBalance = !cell(r, m, 'debit') && !cell(r, m, 'credit');
    const amount = signedAmount(r, m, 'balance', o);
    if (!ref) return issues.push({ row: i + 1, message: 'Missing account.' });
    if (amount === null) return issues.push({ row: i + 1, message: 'Amount isn’t a number.' });
    if (amount === 'blank' || toUnits(amount) === 0n) return; // nothing to open
    lines.push({ ref, amount, natural: usesBalance || undefined });
  });
  const entries: DraftEntry[] = lines.length
    ? [{ row: 1, date: o.date, memo: 'Opening balances', externalId: `opening:${o.date}`, lines, offsetRef: OPENING_EQUITY.name }]
    : [];
  return { entries, issues };
}

// A leading account number has at least one digit: "6100 Travel" → 6100, but "Meals & Entertainment" has none.
export const UNCATEGORIZED_INCOME: NewAccount = { code: '4999', name: 'Uncategorized Income', type: 'income' };
export const UNCATEGORIZED_EXPENSE: NewAccount = { code: '6999', name: 'Uncategorized Expense', type: 'expense' };

/** One statement line: + money in, − money out, from the statement account's point of view. */
export type BankTxn = { row: number; date: string; amount: string; payee: string; key?: string };

/** Statement rows → transactions. flipSigns is for card exports that list charges as positive numbers. */
export function tableTxns(t: Table, m: Mapping, o: Options & { flipSigns: boolean }) {
  const txns: BankTxn[] = [];
  const issues: Issue[] = [];
  t.rows.forEach((r, i) => {
    const row = i + 1;
    const date = parseDate(cell(r, m, 'date'), o.dateFormat);
    if (!date) return issues.push({ row, message: `Unreadable date “${cell(r, m, 'date')}”.` });
    let units: bigint | null;
    if (m.amount !== undefined) {
      const a = parseAmount(cell(r, m, 'amount'), o.decimalComma);
      units = a === null ? null : toUnits(a);
    } else {
      const [inRaw, outRaw] = [cell(r, m, 'moneyIn'), cell(r, m, 'moneyOut')];
      const [inv, outv] = [inRaw ? parseAmount(inRaw, o.decimalComma) : '0', outRaw ? parseAmount(outRaw, o.decimalComma) : '0'];
      // Banks print "money out" either as 50.00 or -50.00; both mean out.
      units = inv === null || outv === null ? null : abs(toUnits(inv)!) - abs(toUnits(outv)!);
    }
    if (units === null) return issues.push({ row, message: 'Unreadable amount.' });
    if (units === 0n) return issues.push({ row, message: 'Zero amount.' });
    // No id column: bank "Reference" columns repeat ("POS", "RENT"), so rows are keyed by content instead.
    txns.push({ row, date, amount: fromUnits(o.flipSigns ? -units : units), payee: cell(r, m, 'description') });
  });
  return { txns, issues };
}

const abs = (u: bigint) => (u < 0n ? -u : u);

const PROCESSOR_PREFIXES = new Set(['sq', 'tst', 'pos', 'pp', 'paypal', 'debit', 'purchase', 'the', 'www']);
/**
 * Groups "STARBUCKS #1234 SEATTLE" and "STARBUCKS #0987" under "starbucks" so one category choice covers both.
 * shortcut: first meaningful word only, so two merchants sharing a first word share a group; the review shows
 * sample payees per group, and a per-transaction override is the upgrade if that bites.
 */
export const payeeKey = (payee: string) =>
  payee
    .toLowerCase()
    .replace(/[^a-z ]+/g, ' ')
    .split(/\s+/)
    .find((w) => w.length > 1 && !PROCESSOR_PREFIXES.has(w)) ?? '(no description)';

/**
 * Stable ids for records without one: an FNV-1a 64-bit hash of the content plus how many times that
 * content has appeared, so two identical coffees on one day both import, and re-importing skips both.
 */
export function contentIds(contents: string[]) {
  const seen = new Map<bigint, number>();
  return contents.map((s) => {
    let h = 0xcbf29ce484222325n;
    for (const c of new TextEncoder().encode(s)) h = ((h ^ BigInt(c)) * 0x100000001b3n) & 0xffffffffffffffffn;
    const n = (seen.get(h) ?? 0) + 1;
    seen.set(h, n);
    return `${h.toString(16)}:${n}`;
  });
}

/** One entry per transaction: statement account ± amount, category ∓ amount. OFX rows carry their own id in `key`. */
export function bankEntries(txns: BankTxn[], bankRef: string, idPrefix: string, categoryFor: (t: BankTxn) => string): DraftEntry[] {
  const ids = contentIds(txns.map((t) => `${t.date}|${t.amount}|${t.payee}`));
  return txns.map((t, i) => {
    return {
      row: t.row,
      date: t.date,
      memo: t.payee || undefined,
      externalId: `${idPrefix}:${t.key ?? ids[i]}`,
      lines: [
        { ref: bankRef, amount: t.amount, description: t.payee || undefined },
        { ref: categoryFor(t), amount: fromUnits(-toUnits(t.amount)!), description: t.payee || undefined },
      ],
    };
  });
}

export const uncategorized = (t: BankTxn) => (t.amount.startsWith('-') ? UNCATEGORIZED_EXPENSE : UNCATEGORIZED_INCOME).name;

/**
 * GL rows → entries. With a reference column, rows sharing reference + date form one entry;
 * without one, consecutive rows on the same date form an entry until they balance.
 * Ids come from each entry's content, so re-importing an overlapping export skips what's already in,
 * while another system's entry "1" on the same date is still a different entry.
 */
export function buildJournal(t: Table, m: Mapping, o: Options, source: string) {
  const issues: Issue[] = [];
  const groups = new Map<string, DraftEntry>();
  const byRef = m.reference !== undefined;
  let open: DraftEntry | undefined;
  let openTotal = 0n;
  t.rows.forEach((r, i) => {
    const row = i + 1;
    const account = cell(r, m, 'account');
    const amount = signedAmount(r, m, 'amount', o);
    if (!account && amount === 'blank') return; // blank or subtotal line
    const date = parseDate(cell(r, m, 'date'), o.dateFormat);
    if (!date) return issues.push({ row, message: `Unreadable date “${cell(r, m, 'date')}”.` });
    if (!account) return issues.push({ row, message: 'Missing account.' });
    if (amount === null) return issues.push({ row, message: 'Amount isn’t a number.' });
    if (amount === 'blank' || toUnits(amount) === 0n) return;
    const ref = cell(r, m, 'reference');
    let e: DraftEntry;
    if (byRef) {
      const key = `${ref}|${date}`;
      e = groups.get(key) ?? { row, date, externalId: '', lines: [] };
      groups.set(key, e);
    } else {
      if (!open || open.date !== date) {
        open = { row, date, externalId: '', lines: [] };
        openTotal = 0n;
        groups.set(`row ${row}`, open);
      }
      e = open;
      openTotal += toUnits(amount)!;
    }
    const description = cell(r, m, 'description') || undefined;
    e.lines.push({ ref: account, amount, description });
    e.memo ??= description ?? (ref || undefined);
    if (!byRef && openTotal === 0n) open = undefined;
  });
  const entries = [...groups.values()];
  const ids = contentIds(entries.map((e) => JSON.stringify([e.date, e.lines])));
  return { entries: entries.map((e, i) => ({ ...e, externalId: `${source}:${ids[i]}` })), issues };
}

const codeOf = (ref: string) => /^([A-Za-z0-9.-]*\d[A-Za-z0-9.-]*)(?:\s*[·:\-–]\s*|\s+)\S/.exec(ref.trim())?.[1];

/** By number, then name, then a leading number ("1000 · Checking"), then the last part of "Parent:Child". */
export function matchAccount(ref: string, accounts: Account[]): Account | undefined {
  if (ref.startsWith('id:')) return accounts.find((a) => a.id === ref.slice(3));
  const r = ref.trim().toLowerCase();
  const code = codeOf(ref)?.toLowerCase();
  const leaf = r.split(':').pop()!.trim();
  return (
    accounts.find((a) => a.code.toLowerCase() === r) ??
    accounts.find((a) => a.name.toLowerCase() === r) ??
    (code ? accounts.find((a) => a.code.toLowerCase() === code) : undefined) ??
    accounts.find((a) => a.name.toLowerCase() === leaf)
  );
}

export const unknownRefs = (entries: DraftEntry[], accounts: Account[]) =>
  [...new Set(entries.flatMap((e) => e.lines.map((l) => l.ref)))].filter((ref) => !matchAccount(ref, accounts));

/** A new account for an unknown reference: its number if it has one, else IMP-1 (made unique by freeCode). */
export function accountFor(ref: string, type: AccountType): NewAccount {
  const code = codeOf(ref) ?? (/^[A-Za-z0-9.-]{1,20}$/.test(ref.trim()) && /\d/.test(ref) ? ref.trim() : 'IMP-1');
  const name = ref.trim().replace(new RegExp(`^${code.replace(/[.-]/g, '\\$&')}\\s*[·:\\-–]?\\s*`), '') || ref.trim();
  return { code, name, type };
}

/** `code` if no account uses it yet, else the next free one (IMP-1 → IMP-2, 3900 → 3901). Adds the result to `taken`. */
export function freeCode(code: string, taken: Set<string>) {
  const [, base, digits] = /^(.*?)(\d+)$/.exec(code) ?? ['', `${code}-`, '0'];
  let c = code;
  for (let n = Number(digits); taken.has(c); ) c = base + String(++n).padStart(digits.length, '0');
  taken.add(c);
  return c;
}

const debitNormal = (t: AccountType) => t === 'asset' || t === 'expense';

export type ApiEntry = { date: string; memo?: string; externalId: string; post: boolean; lines: { accountId: string; amount: string; description?: string }[] };

/** Resolves refs to account ids, applies natural signs, and adds balancing offset lines. */
export function finalize(entries: DraftEntry[], resolve: (ref: string) => Account | undefined) {
  const out: ApiEntry[] = [];
  const issues: Issue[] = [];
  for (const e of entries) {
    const lines: ApiEntry['lines'] = [];
    let total = 0n;
    let bad = '';
    for (const l of e.lines) {
      const a = resolve(l.ref);
      if (!a) {
        bad = `Unknown account “${l.ref}”.`;
        break;
      }
      const units = toUnits(l.amount)!;
      const signed = l.natural && !debitNormal(a.type) ? -units : units;
      total += signed;
      lines.push({ accountId: a.id, amount: fromUnits(signed), description: l.description });
    }
    if (!bad && e.offsetRef && total !== 0n) {
      const off = resolve(e.offsetRef);
      if (!off) bad = `Missing account “${e.offsetRef}”.`;
      else {
        lines.push({ accountId: off.id, amount: fromUnits(-total) });
        total = 0n;
      }
    }
    const merged = lines.filter((l) => toUnits(l.amount) !== 0n);
    if (!bad && total !== 0n) bad = `Debits and credits differ by ${fromUnits(total)}.`;
    if (!bad && merged.length < 2) bad = 'Needs at least two non-zero lines.';
    if (bad) issues.push({ row: e.row, message: bad });
    else out.push({ date: e.date, memo: e.memo, externalId: e.externalId, post: true, lines: merged });
  }
  return { entries: out, issues };
}

